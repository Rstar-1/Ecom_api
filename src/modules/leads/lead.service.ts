import mongoose from "mongoose";
import { LEAD_CATEGORIES, LEAD_SEVERITIES, Lead, type LeadSeverity, type LeadCategory } from "./lead.model";
import {
  AppError,
  baseListFilter,
  bulkFilter,
  cache,
  identifierFilter,
  isObjectId,
  isPermanent,
  logger,
  pagedResult,
  readBulkIds,
  readPagination,
  searchFilter,
  str,
  toBool,
  toNumber,
  type Filter,
} from "../../utils";
import { CREATOR_POPULATE, resolveUserObjectId } from "../roles/role.helpers";
import { Role } from "../roles/role.model";
import { User } from "../users/user.model";
import { Product } from "../products/product.model";
import type { LeadBody, LeadListQuery } from "./lead.types";

const isSeverity = (value: string): value is LeadSeverity => (LEAD_SEVERITIES as readonly string[]).includes(value);

/** First defined value among the aliases (so "" can clear a field). */
const pick = (...values: Array<string | undefined>): string | undefined => values.find((v) => v !== undefined);

const fields = (data: LeadBody) => ({
  name: pick(data.name, data.leadFullName, data.fullName),
  mobile: pick(data.mobile, data.mobileNumber, data.phone, data.contactNumber),
  email: pick(data.email, data.emailAddress),
  location: pick(data.location, data.address, data.city),
  notes: pick(data.requirementDetails, data.notes, data.description, data.requirements),
  active: data.publishedStatus ?? data.isActive,
});

const findLead = async (identifier: string) => {
  const lead = await Lead.findOne(identifierFilter(identifier, (v) => [{ mobile: v }, { email: v.toLowerCase() }]));
  if (!lead) throw AppError.notFound("Lead not found");
  return lead;
};

/**
 * Access filter for Leads:
 * - Admin/DevAdmin sees all leads.
 * - Non-admin vendor sees:
 *   1. Leads assigned to them (vendorBy: userObjId)
 *   2. Leads created by them (createdBy: userObjId)
 *   3. Leads created by admin or system unassigned to any specific vendor (vendorBy: null or undefined)
 */
export const getLeadAccessFilter = async (
  userIdOrIdentifier?: unknown
): Promise<Filter | null> => {
  if (!userIdOrIdentifier) return null;
  const userObjectId = await resolveUserObjectId(userIdOrIdentifier);
  if (!userObjectId) return null;

  // Check if requesting user is Admin
  const requestingUser = await User.findById(userObjectId).populate("roleId").lean();
  if (requestingUser) {
    const roleName = String(
      (requestingUser.roleId as any)?.rolename ||
      (requestingUser.roleId as any)?.name ||
      requestingUser.role ||
      ""
    ).toLowerCase().trim();
    const permissions = (requestingUser.roleId as any)?.permissions || [];
    if (
      roleName === "admin" ||
      roleName === "dev_admin" ||
      roleName === "devadmin" ||
      roleName === "dev admin" ||
      roleName.includes("admin") ||
      (Array.isArray(permissions) && (permissions.includes("Full_Access") || permissions.includes("*")))
    ) {
      return null; // Admin sees all data
    }
  }

  // Find all Admin role IDs
  const adminRoles = await Role.find({
    $or: [
      { rolename: { $in: ["admin", "dev_admin", "devadmin", "dev admin", "administrator"] } },
      { name: { $in: ["admin", "dev_admin", "devadmin", "dev admin", "administrator"] } },
      { permissions: { $in: ["Full_Access", "*"] } },
    ],
  }).select("_id").lean();
  const adminRoleIds = adminRoles.map((r) => r._id);

  // Find all Admin user ObjectIds
  const adminUsers = await User.find({
    $or: [
      { role: { $in: ["admin", "dev_admin", "devadmin", "dev admin", "administrator"] } },
      { roleId: { $in: adminRoleIds } },
    ],
  }).select("_id").lean();

  const userObjId = new mongoose.Types.ObjectId(userObjectId);
  const adminObjectIds: mongoose.Types.ObjectId[] = adminUsers
    .map((u: any) => u._id)
    .filter((id: any) => mongoose.Types.ObjectId.isValid(String(id)))
    .map((id: any) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(String(id))));

  const userMobile = requestingUser?.mobile ? str(requestingUser.mobile) : "";
  const roleName = String(
    (requestingUser?.roleId as any)?.rolename ||
    (requestingUser?.roleId as any)?.name ||
    requestingUser?.role ||
    ""
  ).toLowerCase().trim();
  const isVendor = roleName === "vendor" || roleName.includes("vendor");

  if (isVendor) {
    return {
      $or: [
        // 1. Explicitly assigned to this vendor:
        { vendorBy: userObjId },
        // 2. Created by this vendor:
        { createdBy: userObjId },
        // 3. Matched by clientKey equal to vendor's mobile:
        ...(userMobile ? [{ clientKey: userMobile }] : []),
      ],
    };
  }

  return {
    $or: [
      // 1. Explicitly assigned to this vendor:
      { vendorBy: userObjId },
      // 2. Created by this vendor:
      { createdBy: userObjId },
      // 3. Matched by clientKey equal to vendor's mobile:
      ...(userMobile ? [{ clientKey: userMobile }] : []),
      // 4. Created by admin or unassigned public leads that have NO specific vendor assigned and NO clientKey:
      {
        createdBy: { $in: [...adminObjectIds, null] },
        vendorBy: { $in: [null, undefined] },
        clientKey: { $in: [null, undefined, ""] },
      },
    ],
  };
};

const parseLeadProducts = async (raw: unknown): Promise<{ products: any[]; totalQuantity: number }> => {
  let list: any[] = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
      else if (parsed && typeof parsed === "object") list = [parsed];
      else if (raw.trim()) list = [raw.trim()];
    } catch {
      if (raw.trim()) list = [raw.trim()];
    }
  } else if (raw && typeof raw === "object") {
    list = [raw];
  }

  let totalQuantity = 0;
  const products: any[] = [];

  for (const item of list) {
    if (!item) continue;
    let prodId: any = "";
    let qty = 1;

    if (typeof item === "object") {
      const rawP = item.product !== undefined ? item.product : (item.id || item._id || item.productId);
      prodId = rawP && typeof rawP === "object" ? (rawP.id || rawP._id || rawP.productId) : rawP;
      qty = Math.max(1, toNumber(item.quantity, 1));
    } else {
      prodId = item;
      qty = 1;
    }

    const idStr = str(prodId).trim();
    if (!idStr) continue;

    // Look up product in Product collection by _id OR by custom sequential id (e.g. "PROD-043")
    let productDoc: any = null;
    if (isObjectId(idStr)) {
      productDoc = await Product.findById(idStr).select("_id id productName price image").lean();
    }
    if (!productDoc) {
      productDoc = await Product.findOne({ id: idStr }).select("_id id productName price image").lean();
    }

    totalQuantity += qty;

    if (productDoc) {
      products.push({
        product: productDoc._id,
        productId: productDoc.id,
        id: productDoc.id,
        productName: productDoc.productName,
        quantity: qty,
      });
    } else if (isObjectId(idStr)) {
      products.push({
        product: new mongoose.Types.ObjectId(idStr),
        productId: idStr,
        id: idStr,
        quantity: qty,
      });
    } else {
      products.push({
        product: idStr,
        productId: idStr,
        id: idStr,
        quantity: qty,
      });
    }
  }

  return { products, totalQuantity };
};

/* ================= CREATE ================= */
export const createLead = async (data: LeadBody, createdBy?: string) => {
  const f = fields(data);
  let name = str(f.name);
  const mobile = str(f.mobile);
  const rawCat = str(data.category).toLowerCase();
  const category: LeadCategory = (LEAD_CATEGORIES as readonly string[]).includes(rawCat) ? (rawCat as LeadCategory) : "enquiry";

  if (category !== "product") {
    if (!name) throw AppError.badRequest("Lead Full Name is required");
    if (!mobile) throw AppError.badRequest("Mobile Number is required");
  } else {
    if (!name) {
      name = "Product Lead";
    }
  }

  const resolvedCreatedBy = (await resolveUserObjectId(createdBy || (data as any).createdBy || (data as any).userId)) || (createdBy && isObjectId(createdBy) ? createdBy : undefined);
  const creatorId = resolvedCreatedBy ? new mongoose.Types.ObjectId(resolvedCreatedBy) : null;

  const rawClientKey = str(data.clientKey || (data as any).client_key || (data as any).vendorMobile);
  const rawVendorBy = data.vendorBy || (data as any).VendorBy;
  let resolvedVendorBy = rawVendorBy ? await resolveUserObjectId(rawVendorBy) : null;

  // Resolve vendorBy from clientKey (e.g. vendor mobile) if not directly provided
  if (!resolvedVendorBy && rawClientKey) {
    const vendorUser = await User.findOne({
      $or: [{ mobile: rawClientKey }, { id: rawClientKey }, { email: rawClientKey.toLowerCase() }],
      isDeleted: false,
    }).lean();
    if (vendorUser) {
      resolvedVendorBy = String(vendorUser._id);
    }
  }
  const vendorById = resolvedVendorBy ? new mongoose.Types.ObjectId(resolvedVendorBy) : null;

  const creatorScope = creatorId ? { createdBy: creatorId } : {};
  const vendorScope = vendorById ? { vendorBy: vendorById } : rawClientKey ? { clientKey: rawClientKey } : {};
  if (mobile && (await Lead.exists({ mobile, isDeleted: false, ...creatorScope, ...vendorScope }))) {
    throw AppError.conflict(`Lead with mobile ${mobile} already exists`);
  }

  const severity = str(data.severity).toLowerCase();
  const notes = str(f.notes);

  const { products: parsedProducts, totalQuantity } = await parseLeadProducts(data.products);
  const quantity = totalQuantity > 0 ? totalQuantity : toNumber(data.quantity, 1);

  const lead = new Lead({
    ...(str(data.id) ? { id: str(data.id) } : {}),
    category,
    clientKey: rawClientKey || null,
    products: parsedProducts,
    quantity,
    name,
    mobile,
    email: str(f.email).toLowerCase(),
    location: str(f.location),
    description: notes,
    notes,
    severity: isSeverity(severity) ? severity : "low",
    isActive: f.active !== undefined ? toBool(f.active) : true,
    createdBy: creatorId,
    vendorBy: vendorById,
  });
  await lead.save();

  if (lead.createdBy) await lead.populate("createdBy", CREATOR_POPULATE);
  if (lead.vendorBy) await lead.populate("vendorBy", CREATOR_POPULATE);
  if (lead.products?.length) {
    try {
      await lead.populate([
        { path: "products.product", model: "Product", select: "id productName price image images" },
      ]);
    } catch {
      // ignore
    }
  }
  cache.invalidate("leads");
  logger.info(`LEAD_CREATED: ${lead.name} (${lead.id})`);
  return lead;
};

/* ================= LIST ================= */
export const getLeads = async (query: LeadListQuery = {}) => {
  return cache.wrap(
    "leads",
    query as Record<string, unknown>,
    async () => {
      const filter: Filter = {
        ...baseListFilter({ isDeleted: query.isDeleted, isActive: query.publishedStatus ?? query.isActive }),
        ...searchFilter(query.search, ["id", "name", "mobile", "email", "location", "description", "notes"]),
      };
      if (query.severity) filter.severity = str(query.severity).toLowerCase();
      if (query.category) {
        const catStr = str(query.category).toLowerCase().trim();
        const normalizedCat = (catStr === "orders" || catStr === "product")
          ? "product"
          : (catStr === "leads" || catStr === "manual")
            ? "manual"
            : catStr;
        filter.category = normalizedCat;
      }

      const filterVendorMobile = str(query.clientKey || query.vendorMobile);
      let vendorFilterScope: Filter | null = null;
      if (filterVendorMobile) {
        const vUser = await User.findOne({
          $or: [{ mobile: filterVendorMobile }, { id: filterVendorMobile }],
          isDeleted: false,
        }).lean();
        const vId = vUser ? new mongoose.Types.ObjectId(vUser._id) : null;
        vendorFilterScope = vId
          ? { $or: [{ clientKey: filterVendorMobile }, { vendorBy: vId }] }
          : { clientKey: filterVendorMobile };

        if (Array.isArray(filter.$and)) {
          filter.$and.push(vendorFilterScope);
        } else if (filter.$or) {
          const searchOr = filter.$or;
          delete filter.$or;
          filter.$and = [{ $or: searchOr }, vendorFilterScope];
        } else {
          Object.assign(filter, vendorFilterScope);
        }
      }

      const creatorScope = await getLeadAccessFilter(query.userId || query.createdBy);
      if (creatorScope) {
        if (filter.$or) {
          const searchOr = filter.$or;
          delete filter.$or;
          filter.$and = [{ $or: searchOr }, creatorScope];
        } else {
          Object.assign(filter, creatorScope);
        }
      }

      const paging = readPagination(query, 10, true);
      const base = Lead.find(filter)
        .populate("createdBy", CREATOR_POPULATE)
        .populate("vendorBy", CREATOR_POPULATE)
        .populate({ path: "products.product", model: "Product", select: "id productName price image images" })
        .sort({ createdAt: -1 });

      const categoryScope = filter.category ? { category: filter.category } : {};
      const vendorScope = vendorFilterScope ? vendorFilterScope : {};
      const activeFilter: Filter = { isDeleted: false, isActive: true, ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };
      const inactiveFilter: Filter = { isDeleted: false, isActive: false, ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };
      const trashFilter: Filter = { isDeleted: true, ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };
      const highFilter: Filter = { isDeleted: false, severity: "high", ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };
      const mediumFilter: Filter = { isDeleted: false, severity: "medium", ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };
      const lowFilter: Filter = { isDeleted: false, severity: "low", ...categoryScope, ...(creatorScope ? creatorScope : {}), ...vendorScope };

      const [leads, total, active, inactive, trash, high, medium, low] = await Promise.all([
        base.skip(paging.skip).limit(paging.limit).lean(),
        Lead.countDocuments(filter),
        Lead.countDocuments(activeFilter),
        Lead.countDocuments(inactiveFilter),
        Lead.countDocuments(trashFilter),
        Lead.countDocuments(highFilter),
        Lead.countDocuments(mediumFilter),
        Lead.countDocuments(lowFilter),
      ]);

      const result: any = pagedResult("leads", leads, total, paging);
      result.counts = {
        all: active + inactive,
        active,
        inactive,
        trash,
        high,
        medium,
        low,
      };
      return result;
    },
    30
  );
};

/* ================= GET ONE (Mongo _id, LED-001, mobile or email) ================= */
export const getLeadById = async (identifier: string) =>
  (await findLead(identifier)).populate([
    { path: "createdBy", select: CREATOR_POPULATE },
    { path: "vendorBy", select: CREATOR_POPULATE },
    { path: "products.product", model: "Product", select: "id productName price image images" },
  ]);

/* ================= UPDATE ================= */
export const updateLead = async (identifier: string, data: LeadBody) => {
  const lead = await findLead(identifier);
  const f = fields(data);

  if (data.category !== undefined) {
    const rawCat = str(data.category).toLowerCase();
    if ((LEAD_CATEGORIES as readonly string[]).includes(rawCat as any)) {
      lead.set("category", rawCat);
    }
  }
  if (data.products !== undefined) {
    const { products: parsedProducts, totalQuantity } = await parseLeadProducts(data.products);
    lead.set("products", parsedProducts);
    if (totalQuantity > 0 && data.quantity === undefined) {
      lead.set("quantity", totalQuantity);
    }
  }
  if (data.quantity !== undefined) {
    lead.set("quantity", toNumber(data.quantity, 1));
  }

  const rawVendorBy = data.vendorBy !== undefined ? data.vendorBy : (data as any).VendorBy;
  if (rawVendorBy !== undefined) {
    const resolvedVendorBy = rawVendorBy ? await resolveUserObjectId(rawVendorBy) : null;
    lead.set("vendorBy", resolvedVendorBy ? new mongoose.Types.ObjectId(resolvedVendorBy) : null);
  }

  if (f.name !== undefined) lead.name = str(f.name);
  if (f.mobile !== undefined) lead.mobile = str(f.mobile);
  if (f.email !== undefined) lead.email = str(f.email).toLowerCase();
  if (f.location !== undefined) lead.location = str(f.location);
  if (f.notes !== undefined) {
    lead.description = str(f.notes);
    lead.notes = str(f.notes);
  }
  if (data.severity !== undefined) {
    const severity = str(data.severity).toLowerCase();
    if (isSeverity(severity)) lead.severity = severity;
  }
  if (f.active !== undefined) lead.isActive = toBool(f.active);
  if (data.isDeleted !== undefined) lead.isDeleted = toBool(data.isDeleted);

  await lead.save();
  cache.invalidate("leads");
  if (lead.createdBy) await lead.populate("createdBy", CREATOR_POPULATE);
  if (lead.vendorBy) await lead.populate("vendorBy", CREATOR_POPULATE);
  if (lead.products?.length) {
    try {
      await lead.populate([
        { path: "products.product", model: "Product", select: "id productName price image images" },
      ]);
    } catch {
      // ignore
    }
  }
  logger.info(`LEAD_UPDATED: ${lead.name} (${lead.id})`);
  return lead;
};

/* ================= UPDATE SEVERITY ================= */
export const updateLeadSeverity = (identifier: string, severity: unknown) => {
  const normalized = str(severity).toLowerCase();
  if (!isSeverity(normalized)) {
    throw AppError.badRequest(`Severity must be one of: ${LEAD_SEVERITIES.join(", ")}`);
  }
  return updateLead(identifier, { severity: normalized });
};

/* ================= DELETE (?permanent=true for hard delete) ================= */
export const deleteLead = async (identifier: string, permanent: boolean) => {
  const lead = await findLead(identifier);

  cache.invalidate("leads");
  if (permanent) {
    await Lead.deleteOne({ _id: lead._id });
    logger.info(`LEAD_PERMANENTLY_DELETED: ${lead.name} (${lead.id})`);
    return { message: "Lead permanently deleted", id: lead.id };
  }

  lead.isDeleted = true;
  await lead.save();
  logger.info(`LEAD_SOFT_DELETED: ${lead.name} (${lead.id})`);
  return { message: "Lead soft deleted", id: lead.id };
};

/* ================= BULK DELETE ================= */
export const bulkDeleteLeads = async (body: unknown) => {
  const filter = bulkFilter(readBulkIds(body, "leadIds"));
  cache.invalidate("leads");

  if (isPermanent(body)) {
    const result = await Lead.deleteMany(filter);
    return { message: `${result.deletedCount} leads permanently deleted`, deletedCount: result.deletedCount };
  }

  const result = await Lead.updateMany(filter, { $set: { isDeleted: true } });
  return { message: `${result.modifiedCount} leads soft deleted`, modifiedCount: result.modifiedCount };
};
