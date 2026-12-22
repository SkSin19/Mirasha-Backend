/*
 * Search by meaning. Shared by the storefront (lib/semantic.js) and the API
 * (backend/src/ai/semantic.js): the two files are identical, so change both.
 *
 * A query is turned into weighted words: the shopper's own words, the words that mean the same
 * thing ("can't sleep", "neend" -> sleep, relax, magnesium), corrected spellings and the word still being
 * typed. Those are ranked against the product or article, where a name counts more than a
 * description. It runs in memory with no outside service, so it is instant and free.
 *
 * Teach it new words by adding to CONCEPTS, or by adding tags to a product.
 */

const STOP = new Set(
  "a an and any am are as at be been best buy by can cant could do does dont everyday feel feeling for from fall get getting give good have help how i im in into is issue it its lack less like loss me more my need no not of on or our please problem product products recommend reduce remedy should show some something stop suggest support take that the thing this to too treatment use used very want was what when which who will with you your ka ke ki ko liye mein se hai hona chahiye wala wali aur nahi nahin aati rahi raha mujhe mera meri".split(" ")
);

/** Words people use on the left, words the catalogue uses on the right. */
const CONCEPTS = [
  ["sleep, sleepless, asleep, insomnia, bedtime, night, nighttime, neend, neendh, sona, awake, restless", "sleep, relax, relaxation, rest, restore, magnesium"],
  ["stress, stressed, anxious, anxiety, tension, calm, relax, relaxation, relaxing, unwind, tanav, chinta, mood", "relax, relaxation, calm, rest, sleep, magnesium"],
  ["energy, energetic, tired, tiredness, fatigue, exhausted, lazy, low energy, weakness, weak, kamzori, kamjori, thakan, thakaan, thakavat, stamina, taakat, takat, boost, active, vitality, urja", "energy, stamina, vitality, strength, shilajit, b12"],
  ["gym, workout, muscle, exercise, fitness, performance, strength, strong, athlete, bodybuilding, endurance, training, power", "strength, performance, stamina, energy, recovery, shilajit"],
  ["men, man, male, husband, dad, father, mens, mardana, testosterone", "shilajit, vitality, stamina, strength"],
  ["women, woman, female, wife, mom, mother, girl, beauty", "collagen, skin, hair, nail, glow"],
  ["hair, hairfall, bald, baldness, thinning, dandruff, scalp, regrow, regrowth, baal, bal, haircare, frizz", "hair, scalp, rosemary, collagen"],
  ["skin, glow, glowing, wrinkle, ageing, aging, anti ageing, anti aging, youthful, complexion, acne, pimple, face, twacha, chehra, nikhar, elasticity, dry skin", "skin, glow, collagen, buckthorn"],
  ["nail, brittle, joint, knee, bone, cartilage, jodo, ghutna, flexibility", "joint, nail, collagen"],
  ["digestion, digestive, stomach, gut, bloating, bloated, gas, acidity, indigestion, constipation, pet, pachan, hajma, kabz, tummy, probiotic", "digestion, gut, cider, vinegar, moringa, metabolism"],
  ["weight, fat, slim, slimming, belly, obesity, diet, metabolism, motapa, wajan, vajan, lose weight, acv", "weight, metabolism, cider, vinegar, moringa"],
  ["detox, cleanse, cleansing, purify, toxin", "detox, moringa, cider, vinegar"],
  ["immunity, immune, cold, cough, sick, illness, infection, flu, monsoon, winter, rog, pratirodhak", "immunity, buckthorn, omega, moringa, multivitamin"],
  ["focus, concentration, memory, brain, study, student, exam, dimag, yaaddasht, attention, office, nerve, nervous", "focus, nervous, b12, brain"],
  ["vitamin, multivitamin, nutrition, nutrient, supplement, deficiency, daily, poshan, health, healthy, wellness", "multivitamin, vitamin, nutrition, b12, wellness"],
  ["omega, omega3, fatty acid, juice, drink, ras, berry", "omega, buckthorn, juice"],
  ["cramp, soreness, sore, recovery, muscle pain, recover", "recovery, magnesium, relax"],
  ["mineral, fulvic, himalayan, pahadi, salajeet, silajit, shilajeet, shilajit, resin", "shilajit, himalayan, mineral, resin"],
  ["honey, shahad, stick, travel, sachet, on the go", "honey, stick"],
  ["chewable, candy, sweet, tasty, gummy, chew, kids friendly", "gummy"],
  ["pill, tablet, capsule, goli, softgel", "tablet, capsule"],
  ["oil, tel, massage", "oil"],
  ["sugar free, sugarless, sweetener, no sugar, cheeni, sugar", "sugar"],
  ["combo, kit, bundle, pack, set, gift, gifting, present, tohfa, box, hamper, together", "combo, kit, pack, box, duo, stack"],
  ["dosha, vata, pitta, kapha, prakriti, ayurveda, ayurvedic, herbal, herb, traditional, desi", "ayurveda, dosha, rasayana"],
];

const stem = (t) => {
  if (t.length > 4 && t.endsWith("ies")) return t.slice(0, -3) + "y";
  if (/(x|ch|sh|ss)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && /[^su]s$/.test(t)) return t.slice(0, -1);
  if (t.length > 6 && t.endsWith("ing")) return t.slice(0, -3);
  return t;
};

/** @param {unknown} text @returns {string[]} */
export function tokenize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .normalize("NFKD")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);
}

const phrases = (list) => list.split(",").map((p) => tokenize(p).join(" ")).filter(Boolean);
const MEANINGS = CONCEPTS.map(([said, means]) => ({ said: new Set(phrases(said)), means: [...new Set(means.split(",").flatMap(tokenize))] }));
const KNOWN = new Set(MEANINGS.flatMap((m) => [...m.said].filter((s) => !s.includes(" "))));

/** Edit distance (a swapped pair counts as one slip), giving up once it is over `max`. */
function slips(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before = [];
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1);
    }
    before = row;
    row = next;
  }
  return row[b.length];
}

function nearest(word, vocab) {
  const max = word.length >= 8 ? 2 : word.length >= 5 ? 1 : 0;
  if (!max) return null;
  let best = null;
  let least = max + 1;
  for (const v of vocab) {
    if (v[0] !== word[0]) continue;
    const d = slips(word, v, max);
    if (d < least) [best, least] = [v, d];
  }
  return best;
}

/**
 * The words to look for and how much each one counts (1 = the shopper's own word).
 * @param {string} query
 * @param {Set<string>} [vocab] every word in the things being searched
 * @returns {Map<string, number>}
 */
export function expand(query, vocab = new Set()) {
  const want = new Map();
  const add = (w, n) => want.set(w, Math.max(n, want.get(w) ?? 0));
  const typed = tokenize(query);
  const said = typed.map((t, i) => {
    if (vocab.has(t) || KNOWN.has(t)) return t;
    // the last word may still be half typed
    if (i === typed.length - 1 && t.length >= 2) {
      const starts = [...vocab].filter((v) => v.startsWith(t));
      if (starts.length) {
        starts.forEach((v) => add(v, 0.8));
        return t;
      }
      const meant = [...KNOWN].find((v) => t.length >= 3 && v.startsWith(t));
      if (meant) return meant;
    }
    return nearest(t, vocab) ?? nearest(t, KNOWN) ?? t;
  });
  said.forEach((t) => add(t, 1));
  const line = ` ${said.join(" ")} `;
  for (const m of MEANINGS) {
    if ([...m.said].some((s) => line.includes(` ${s} `))) m.means.forEach((w) => add(w, 0.55));
  }
  return want;
}

/**
 * @typedef {{ key: string, words: Map<string, number> }} Doc
 * @typedef {{ docs: Doc[], vocab: Set<string>, seen: Map<string, number> }} SearchIndex
 */

/**
 * @param {{ key: string, fields: [unknown, number][] }[]} items each field is [text, how much it counts]
 * @returns {SearchIndex}
 */
export function buildIndex(items) {
  const seen = new Map();
  const docs = items.map(({ key, fields }) => {
    const words = new Map();
    for (const [text, weight] of fields) for (const t of new Set(tokenize(text))) words.set(t, Math.max(weight, words.get(t) ?? 0));
    for (const t of words.keys()) seen.set(t, (seen.get(t) ?? 0) + 1);
    return { key, words };
  });
  return { docs, seen, vocab: new Set(seen.keys()) };
}

/**
 * Best match first. Weak matches are dropped when there are strong ones.
 * @param {SearchIndex} index
 * @param {string} query
 * @returns {{ key: string, score: number }[]}
 */
export function search(index, query) {
  const want = expand(query, index.vocab);
  const n = index.docs.length;
  const found = index.docs
    .map(({ key, words }) => {
      let score = 0;
      for (const [w, much] of want) {
        const weight = words.get(w);
        if (weight) score += much * weight * Math.log(1 + n / (index.seen.get(w) ?? 1));
      }
      return { key, score };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score);
  return found.filter((r) => r.score >= found[0].score * 0.3);
}

/**
 * "under 500", "below ₹999", "500 se kam": the most the shopper wants to pay, and the query without it.
 * @param {string} query
 * @returns {{ text: string, max: number | null }}
 */
export function priceLimit(query) {
  const m = query.match(/(?:under|below|within|less than|upto|up to|max)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})/i) ?? query.match(/(?:rs\.?|₹)?\s*(\d{2,6})\s*(?:se kam|or less|ke andar)/i);
  return m ? { text: query.replace(m[0], " ").trim(), max: Number(m[1]) } : { text: query, max: null };
}
