/**
 * RetailPilot article master -> product_table and the product hierarchy
 * tables (product_department, categories, subcategories, brands).
 *
 * Item code: product_id is RetailPilot's article id. An article that is
 * already here keeps its product (found by product_table.retailpilot_article_id,
 * else by its old code, articles.external_id = legacy_code); a new
 * one gets its article id. The old code is only ever stored, in legacy_code,
 * never used as an id. Old codes run 2-52,018 and RetailPilot ids start at
 * 100,001, so the two never meet.
 *
 * Hierarchy: RetailPilot's departments, categories, subcategories and
 * brands are written into our hierarchy tables under RetailPilot's own ids
 * (an existing row with the same id is renamed), and every product points
 * at them. Old rows RetailPilot does not have are left for now and reported
 * (stale_old_rows) so they can be cleaned up once nothing needs them.
 */

const LEVELS = {
  department: { rp: "department-cpg", table: "product_department", id: "department_id", name: "department_name", parent: null },
  category: { rp: "category-cpg", table: "categories", id: "category_id", name: "category_name", parent: "department", parentCol: "department_id" },
  subcategory: { rp: "subcategory-cpg", table: "subcategories", id: "subcategory_id", name: "subcategory_name", parent: "category", parentCol: "category_id" },
  brand: { rp: "brand-cpg", table: "brands", id: "brand_id", name: "brand_name", parent: "category", parentCol: "category_id" },
};
// Parents before children, so a child's parent id is known when it is written.
const LEVEL_ORDER = ["department", "category", "subcategory", "brand"];
const MANUFACTURER_LEVEL = "manufacturer-cpg";

/**
 * Where the article master is read. masterhub owns the articles, so its own
 * address comes first: public.articles and derived.article_taxonomy /
 * derived.hierarchy_master (as the Article Store Master report reads them).
 * runway's address shows the same tables as masterhub.* and is the fallback.
 */
const ARTICLE_SOURCES = {
  masterhub: { articles: "public.articles", taxonomy: "derived.article_taxonomy", hierarchy: "derived.hierarchy_master" },
  runway: { articles: "masterhub.articles", taxonomy: "masterhub.article_taxonomy", hierarchy: "masterhub.hierarchy_master" },
};

function buildArticleQuery(source = "masterhub") {
  const t = ARTICLE_SOURCES[source];
  return `
SELECT slug AS article_id, external_id, article_name, preparation_type
FROM ${t.articles}
ORDER BY slug
`;
}

function buildTaxonomyQuery(source = "masterhub") {
  const t = ARTICLE_SOURCES[source];
  return `
SELECT t.article_id, t.level_id, t.hierarchy_id, h.hierarchy_name
FROM ${t.taxonomy} t
JOIN ${t.hierarchy} h ON h.hierarchy_id = t.hierarchy_id AND h.level_id = t.level_id
ORDER BY t.article_id, t.level_id
`;
}

function toInt(v) {
  const s = v == null ? "" : String(v).trim();
  return /^\d+$/.test(s) ? parseInt(s, 10) : null;
}

const cleanName = (v) => (v == null ? "" : String(v).replace(/\s+/g, " ").trim());
const nameKey = (v) => cleanName(v).toLowerCase();

/**
 * @param articles rows of buildArticleQuery
 * @param existingByArticleId Map<retailpilot article id, product_id> from product_table
 * @param existingByLegacyCode Map<old item code, product_id> from product_table
 * @returns Map<article id, product_id>
 */
function resolveProductIds(articles, existingByArticleId, existingByLegacyCode = new Map()) {
  const ids = new Map();
  for (const a of articles) {
    const articleId = toInt(a.article_id);
    if (articleId == null) continue;
    const legacy = toInt(a.external_id);
    ids.set(
      articleId,
      existingByArticleId.get(articleId) ?? (legacy != null ? existingByLegacyCode.get(legacy) : undefined) ?? articleId
    );
  }
  return ids;
}

/**
 * Per article: { department, category, subcategory, brand, manufacturer } as
 * { id, name } of RetailPilot nodes.
 */
function taxonomyByArticle(taxonomyRows) {
  const byLevelId = Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [v.rp, k]));
  const out = new Map();
  for (const r of taxonomyRows) {
    const articleId = toInt(r.article_id);
    if (articleId == null) continue;
    const level = r.level_id === MANUFACTURER_LEVEL ? "manufacturer" : byLevelId[r.level_id];
    if (!level) continue;
    if (!out.has(articleId)) out.set(articleId, {});
    out.get(articleId)[level] = { id: toInt(r.hierarchy_id), name: cleanName(r.hierarchy_name) };
  }
  return out;
}

/**
 * The RetailPilot nodes of each level, each with its name and the parent
 * node most of its articles sit under (RetailPilot keeps no parent link).
 * @returns { [level]: Map<rp id, { name, parentRpId }> }
 */
function collectNodes(taxonomy) {
  const nodes = {};
  const parentVotes = {};
  for (const level of LEVEL_ORDER) {
    nodes[level] = new Map();
    parentVotes[level] = new Map();
  }
  for (const t of taxonomy.values()) {
    for (const level of LEVEL_ORDER) {
      const node = t[level];
      if (!node || node.id == null || !node.name) continue;
      if (!nodes[level].has(node.id)) nodes[level].set(node.id, { name: node.name, parentRpId: null });
      const parentLevel = LEVELS[level].parent;
      const parent = parentLevel && t[parentLevel];
      if (parent && parent.id != null) {
        const votes = parentVotes[level].get(node.id) || new Map();
        votes.set(parent.id, (votes.get(parent.id) || 0) + 1);
        parentVotes[level].set(node.id, votes);
      }
    }
  }
  for (const level of LEVEL_ORDER) {
    for (const [id, votes] of parentVotes[level]) {
      let best = null;
      let bestCount = -1;
      for (const [pid, n] of votes) {
        if (n > bestCount || (n === bestCount && pid < best)) {
          best = pid;
          bestCount = n;
        }
      }
      nodes[level].get(id).parentRpId = best;
    }
  }
  return nodes;
}

/**
 * Hierarchy rows to upsert for one level: { id, name, parentId }, all
 * RetailPilot ids. A node with no parent takes 0, the value the NOT NULL
 * parent columns take when unknown.
 */
function hierarchyRows(level, rpNodes) {
  const rows = [];
  for (const [rpId, node] of rpNodes) {
    rows.push({
      id: rpId,
      name: node.name.slice(0, 255),
      parentId: LEVELS[level].parent ? (node.parentRpId ?? 0) : null,
    });
  }
  return rows;
}

/**
 * product_table rows: the fields RetailPilot owns. Distributor, buyer,
 * pack sizes (purchase_uom / store_uom) and the rest are not in
 * RetailPilot and are left as they are.
 */
function productRows(articles, productIdOf, taxonomy) {
  const rows = [];
  for (const a of articles) {
    const articleId = toInt(a.article_id);
    if (articleId == null) continue;
    const t = taxonomy.get(articleId) || {};
    const local = (level) => (t[level] && t[level].id != null ? t[level].id : null);
    const name = cleanName(a.article_name);
    rows.push({
      product_id: productIdOf.get(articleId),
      retailpilot_article_id: articleId,
      legacy_code: toInt(a.external_id),
      de_name: name ? name.slice(0, 500) : null,
      de_display_name: name ? name.slice(0, 255) : null,
      de_preparation_type: a.preparation_type ? String(a.preparation_type).slice(0, 200) : null,
      de_manufacturer_name: t.manufacturer && t.manufacturer.name ? t.manufacturer.name.slice(0, 255) : null,
      department_id: local("department"),
      category_id: local("category"),
      subcategory_id: local("subcategory"),
      brand_id: local("brand"),
    });
  }
  return rows;
}

/**
 * Item master fields from RetailPilot article attributes (masterhub
 * derived.article_store_attributes): purchase return allowed and total
 * shelf life in days. Read by the product sync, one row per article.
 */
const RETURN_ATTRIBUTE = "purchase_return_allowed";
const SHELF_LIFE_ATTRIBUTE = "total_shelf_life_in_days";
const ITEM_FACTS_QUERY = `
SELECT a.article_id, a.store_id, a.attr_id, a.attr_value
FROM derived.article_store_attributes a
WHERE a.attr_id IN ('${RETURN_ATTRIBUTE}', '${SHELF_LIFE_ATTRIBUTE}')
ORDER BY a.article_id, a.attr_id, a.store_id`;

const TRUE_WORDS = new Set(["true", "t", "1", "yes", "y"]);
const FALSE_WORDS = new Set(["false", "f", "0", "no", "n"]);

/**
 * One row per article: { article_id, return_allowed (true / false / null),
 * shelf_life_days (whole days / null) }. RetailPilot keeps one value per
 * item today; should an item's stores ever disagree, return is taken as no
 * (the safe side) and the shortest shelf life is kept, and the item is
 * counted in `mixed`. Values that do not parse are counted in `skipped`.
 */
function itemFactRows(raw) {
  const items = new Map();
  const mixed = new Set();
  let skipped = 0;
  const get = (id) => {
    if (!items.has(id)) items.set(id, { article_id: id, return_allowed: null, shelf_life_days: null });
    return items.get(id);
  };
  (raw || []).forEach((r) => {
    const id = Number(r && r.article_id);
    const v = String(r && r.attr_value != null ? r.attr_value : "").trim().toLowerCase();
    if (!Number.isInteger(id) || id <= 0) return skipped++;
    if (r.attr_id === RETURN_ATTRIBUTE) {
      let allowed;
      if (TRUE_WORDS.has(v)) allowed = true;
      else if (FALSE_WORDS.has(v)) allowed = false;
      else return skipped++;
      const it = get(id);
      if (it.return_allowed !== null && it.return_allowed !== allowed) mixed.add(id);
      it.return_allowed = it.return_allowed === null ? allowed : it.return_allowed && allowed;
    } else if (r.attr_id === SHELF_LIFE_ATTRIBUTE) {
      const days = Number(v);
      if (!/^\d+(\.\d+)?$/.test(v) || !(days > 0)) return skipped++;
      const it = get(id);
      const d = Math.round(days);
      if (it.shelf_life_days !== null && it.shelf_life_days !== d) mixed.add(id);
      it.shelf_life_days = it.shelf_life_days === null ? d : Math.min(it.shelf_life_days, d);
    }
  });
  return { rows: [...items.values()], mixed: mixed.size, skipped };
}

module.exports = {
  RETURN_ATTRIBUTE,
  SHELF_LIFE_ATTRIBUTE,
  ITEM_FACTS_QUERY,
  itemFactRows,
  LEVELS,
  LEVEL_ORDER,
  ARTICLE_SOURCES,
  buildArticleQuery,
  buildTaxonomyQuery,
  resolveProductIds,
  taxonomyByArticle,
  collectNodes,
  hierarchyRows,
  productRows,
};
