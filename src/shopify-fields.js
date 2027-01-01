// The product details Shopify has no box for (tagline, ingredients, dosage, combo contents...)
// are kept in "metafields": extra boxes on each product's page in the Shopify admin. This file
// says which boxes there are and translates between them and the website's own fields.

export const NAMESPACE = "mirasha";

const line = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const lines = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const parseList = (v) => {
  try {
    const list = JSON.parse(v);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

const single = { type: "single_line_text_field", encode: line, decode: (v) => v.trim() };
const multi = { type: "multi_line_text_field", encode: (v) => String(v ?? "").trim(), decode: (v) => v.trim() };
const flag = { type: "boolean", encode: (v) => String(Boolean(v)), decode: (v) => v === "true" };
const list = {
  type: "list.single_line_text_field",
  encode: (v) => ((v ?? []).map(line).filter(Boolean).length ? JSON.stringify(v.map(line).filter(Boolean)) : ""),
  decode: (v) => parseList(v).map(String),
};
const DOSHAS = ["Vata", "Pitta", "Kapha"];

function decodeFaq(v) {
  const out = [];
  let part = null;
  for (const row of lines(v)) {
    const m = /^(q|a)\s*[:.)-]\s*(.*)$/i.exec(row);
    if (m?.[1].toLowerCase() === "q") {
      out.push({ q: m[2], a: "" });
      part = "q";
    } else if (out.length) {
      if (m) part = "a";
      const last = out.at(-1);
      last[part] = [last[part], m ? m[2] : row].filter(Boolean).join(part === "a" ? "\n" : " ");
    }
  }
  return out.filter((f) => f.q);
}

/** key = the box in Shopify, field = the product field on the website */
export const FIELDS = [
  { key: "tagline", field: "tagline", name: "Tagline", help: "One line under the product name", ...single },
  { key: "sanskrit_name", field: "sanskritName", name: "Sanskrit name", ...single },
  { key: "bestseller", field: "isBestseller", name: "Bestseller badge", ...flag },
  { key: "featured", field: "isFeatured", name: "Show first in the shop", ...flag },
  {
    key: "key_ingredients", field: "keyIngredients", name: "Key ingredients", help: "One per line: Name | Latin name | Amount | What it does",
    type: multi.type,
    encode: (v) => (v ?? []).filter((i) => i?.name).map((i) => [i.name, i.latin, i.amount, i.role].map((x) => line(x).replace(/\|/g, "/")).join(" | ").replace(/(\s*\|\s*)+$/, "")).join("\n"),
    decode: (v) => lines(v).map((row) => { const [name = "", latin = "", amount = "", role = ""] = row.split("|").map((x) => x.trim()); return { name, latin, amount, role }; }).filter((i) => i.name),
  },
  { key: "dosage", field: "dosage", name: "Dosage", ...single },
  { key: "doshas", field: "doshas", name: "Balances (doshas)", help: "Vata, Pitta or Kapha", ...list, decode: (v) => DOSHAS.filter((d) => parseList(v).some((x) => line(x).toLowerCase() === d.toLowerCase())) },
  { key: "precautions", field: "precautions", name: "Precautions", ...list },
  { key: "certifications", field: "certifications", name: "Certifications", help: "For example: Lab Tested", ...list },
  {
    key: "faq", field: "faq", name: "Frequently asked questions", help: "Write Q: and the question, then A: and the answer on the next line",
    type: multi.type,
    encode: (v) => (v ?? []).filter((f) => f?.q).map((f) => `Q: ${line(f.q)}\nA: ${String(f.a ?? "").trim()}`).join("\n\n"),
    decode: decodeFaq,
  },
  { key: "shelf_life", field: "shelfLife", name: "Shelf life", ...single },
  { key: "storage", field: "storage", name: "Storage", ...multi },
  { key: "manufacturer", field: "manufacturer", name: "Manufacturer", ...multi },
  { key: "country_of_origin", field: "countryOfOrigin", name: "Country of origin", ...single },
  { key: "licence", field: "ayushLicense", name: "Licence number (FSSAI / AYUSH)", ...single },
  { key: "search_title", field: "seoTitle", name: "Search title", help: "What Google shows as the headline. Leave empty: the website writes it", ...single },
  { key: "search_description", field: "seoDescription", name: "Search description", help: "The text under it, up to about 155 characters. Leave empty: the website writes it", ...multi },
  { key: "combo_items", field: "components", name: "Combo contents", help: "For combos: pick the products inside. Leave empty for a normal product.", type: "list.variant_reference" },
  { key: "combo_quantities", field: "components", name: "Combo quantities", help: "How many of each, in the same order. Empty means one of each.", type: "list.number_integer" },
];
export const COMBO_KEYS = ["combo_items", "combo_quantities"];

/** A Shopify product's boxes as { key: value } */
export const readFields = (node) => Object.fromEntries((node.metafields?.nodes ?? []).filter((m) => FIELDS.some((f) => f.key === m.key)).map((m) => [m.key, m.value]).sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * The website's product as Shopify values; "" means the box is empty.
 * `combos.idOf(slug, sku)` finds the Shopify size behind an item of a combo.
 */
export function encodeFields(p, combos) {
  const out = {};
  for (const f of FIELDS) if (f.encode) out[f.key] = f.encode(p[f.field]);
  const items = (p.components ?? []).map((c) => ({ id: combos.idOf(c.slug, c.sku), quantity: Math.max(1, Math.round(c.quantity ?? 1)) })).filter((c) => c.id);
  out.combo_items = items.length ? JSON.stringify(items.map((c) => c.id)) : "";
  out.combo_quantities = items.some((c) => c.quantity !== 1) ? JSON.stringify(items.map((c) => c.quantity)) : "";
  return out;
}

/** Website fields for these boxes. `combos.of(id)` finds our product behind a Shopify size. */
export function decodeFields(values, keys, combos) {
  const set = {};
  for (const f of FIELDS) if (f.decode && keys.includes(f.key)) set[f.field] = f.decode(values[f.key] ?? "");
  if (keys.some((k) => COMBO_KEYS.includes(k))) {
    const quantities = parseList(values.combo_quantities ?? "");
    set.components = parseList(values.combo_items ?? "")
      .map((id, i) => ({ item: combos.of(id), quantity: Math.max(1, Number(quantities[i]) || 1) }))
      .filter((c) => c.item)
      .map((c) => ({ ...c.item, quantity: c.quantity }));
    set.isCombo = set.components.length > 0;
  }
  return set;
}

/** Does this combo contain a Shopify size we don't know (yet)? */
export const comboUnknown = (values, combos) => parseList(values?.combo_items ?? "").some((id) => !combos.of(id));

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const canonical = (v) => {
  try {
    return JSON.stringify(JSON.parse(v));
  } catch {
    return String(v ?? "").replace(/\r\n/g, "\n");
  }
};
export const sameValue = (a, b) => canonical(a ?? "") === canonical(b ?? "");

export const changedKeys = (a, b) => FIELDS.map((f) => f.key).filter((k) => !sameValue(a?.[k], b?.[k]));

/** The boxes an edit on the website touched. */
export const editedKeys = (before, after) => FIELDS.filter((f) => !same(before[f.field], after[f.field])).map((f) => f.key);

/** Creates the boxes on Shopify's product page. Safe to repeat. */
export async function ensureDefinitions(admin) {
  const { metafieldDefinitions } = await admin(`query syncDefinitions($ns: String!) { metafieldDefinitions(first: 100, ownerType: PRODUCT, namespace: $ns) { nodes { key } } }`, { ns: NAMESPACE });
  const have = new Set(metafieldDefinitions.nodes.map((d) => d.key));
  for (const f of FIELDS) {
    if (have.has(f.key)) continue;
    const create = async (pin) =>
      (
        await admin(`mutation syncDefinition($definition: MetafieldDefinitionInput!) { metafieldDefinitionCreate(definition: $definition) { userErrors { code message } } }`, {
          definition: { namespace: NAMESPACE, key: f.key, name: f.name, description: f.help ?? "", type: f.type, ownerType: "PRODUCT", pin },
        })
      ).metafieldDefinitionCreate.userErrors[0];
    let error = await create(true); // pinned = shown on the product page straight away
    if (error?.code === "PINNED_LIMIT_REACHED") error = await create(false);
    if (error && error.code !== "TAKEN") throw Object.assign(new Error(`Shopify said: ${f.name}: ${error.message}`), { status: 409 });
  }
}

/** Writes these boxes on one Shopify product. */
export async function writeFields(admin, check, ownerId, values, keys) {
  const wanted = FIELDS.filter((f) => keys.includes(f.key));
  const filled = wanted.filter((f) => values[f.key]);
  const empty = wanted.filter((f) => !values[f.key]);
  if (filled.length) {
    const r = await admin(`mutation syncFields($metafields: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $metafields) { userErrors { field message } } }`, {
      metafields: filled.map((f) => ({ ownerId, namespace: NAMESPACE, key: f.key, type: f.type, value: values[f.key] })),
    });
    check(r.metafieldsSet);
  }
  if (empty.length) {
    const r = await admin(`mutation syncFieldsClear($metafields: [MetafieldIdentifierInput!]!) { metafieldsDelete(metafields: $metafields) { userErrors { field message } } }`, {
      metafields: empty.map((f) => ({ ownerId, namespace: NAMESPACE, key: f.key })),
    });
    check(r.metafieldsDelete);
  }
}
