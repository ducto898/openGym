/* The food diary (fork, VietNutri / Compound V): search_food, get_food, lookup_barcode, log_meal,
   update_meal, delete_meal, get_day and get_range. One Claude connector for training and food: the
   diary itself lives in the Compound V server (Python, ClaudeProjects\VietNutri\server), and these
   tools are thin proxies to its REST API on the compose network.

   Who the diary belongs to is the profile of the request (the token's, over HTTP), sent as
   X-CompoundV-User with the shared X-CompoundV-Service secret; Compound V keys the diary by it
   ("og:<id>") and never sees the token. A scoped token needs the `nutrition` category: view to read,
   apply to log or change (server.js TOOL_NEEDS), checked again here before any call.

   Env: COMPOUNDV_URL (http://nutri:8790), COMPOUNDV_SERVICE_SECRET. Without both the tools are not
   offered at all. */
import { z } from 'zod'
import { localUid, currentProfile } from './state.js'

const fail = (code, message) => Object.assign(new Error(message), { code })
const TIMEOUT_MS = 15000
const UID_RE = /^[A-Za-z0-9_-]{1,64}$/
const RANK = { off: 0, view: 1, apply: 2 }

export const NUTRITION_SOURCES = ['nin_dish', 'nin_ingredient', 'opennutrition', 'recipe', 'user']
export const MEAL_TYPES = ['breakfast', 'lunch', 'dinner', 'snack']

/** Whether this MCP server can reach a Compound V server at all. */
export function nutritionConfigured(env = process.env) {
  return !!(String(env.COMPOUNDV_URL || '').trim() && String(env.COMPOUNDV_SERVICE_SECRET || '').trim())
}

// Writes per hour, per profile: a day is a handful of meals plus a correction or two; a client
// looping on log_meal is not.
export const NUTRITION_WRITE_LIMIT = 60
const WINDOW_MS = 60 * 60000
const writesBy = new Map()
export const _resetNutritionWindow = () => { writesBy.clear() }
function takeWrite(uid, now = Date.now()) {
  const list = (writesBy.get(uid) || []).filter(t => now - t < WINDOW_MS)
  if (list.length >= NUTRITION_WRITE_LIMIT) throw fail('ERATE', `already ${NUTRITION_WRITE_LIMIT} diary changes in the last hour; nothing was saved`)
  if (writesBy.size > 1000 && !writesBy.has(uid)) writesBy.clear()
  list.push(now)
  writesBy.set(uid, list)
}

/** One call to Compound V for the profile in hand. → the parsed JSON body (null for 204). */
export async function nutri(method, path, { body, query, level = 'view' } = {}, { env = process.env, fetchImpl = fetch } = {}) {
  if (!nutritionConfigured(env)) throw fail('ENOCONFIG', 'the food diary is not set up on this server (COMPOUNDV_URL, COMPOUNDV_SERVICE_SECRET)')
  // The token's own scopes, again: the list a client sees is filtered already (server.js), but a
  // tool is never trusted to have been reached only through that list.
  const scopes = currentProfile()?.scopes
  if (scopes && (RANK[scopes.nutrition] || 0) < RANK[level]) throw fail('ESCOPE', `this connection may not ${level === 'apply' ? 'change' : 'see'} the food diary`)
  const uid = localUid()
  if (typeof uid !== 'string' || !UID_RE.test(uid)) throw fail('EPROFILE', 'no openGym profile to keep the diary for')
  if (level === 'apply') takeWrite(uid)
  const base = String(env.COMPOUNDV_URL).trim().replace(/\/+$/, '')
  const qs = query ? '?' + new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])) : ''
  let res
  try {
    res = await fetchImpl(base + path + (qs === '?' ? '' : qs), {
      method,
      headers: {
        'X-CompoundV-Service': String(env.COMPOUNDV_SERVICE_SECRET).trim(),
        'X-CompoundV-User': uid,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'error',
    })
  } catch (e) {
    throw fail('EUNREACHABLE', e?.name === 'TimeoutError' ? 'the food diary did not answer in time' : 'the food diary could not be reached')
  }
  if (res.status === 204) return null
  let out = null
  try { out = await res.json() } catch { /* an empty or non-JSON answer: the status says it */ }
  if (res.ok) return out
  const why = typeof out?.error === 'string' ? out.error.slice(0, 300) : `HTTP ${res.status}`
  if (res.status === 404) throw fail('ENOTFOUND', why)
  if (res.status === 400) throw fail('EINVALID', why)
  if (res.status === 401 || res.status === 403) throw fail('EAUTH', 'the food diary refused this server (service secret)')
  if (res.status === 413) throw fail('EINVALID', 'that meal is too large')
  if (res.status === 429 || res.status === 503) throw fail('ERATE', 'the food diary is busy, try again shortly')
  throw fail('EAPI', why)
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
const item = z.object({
  source: z.enum(NUTRITION_SOURCES),
  code: z.string().max(64).optional(),
  grams: z.number().positive().max(5000).optional().describe('for per_100g foods'),
  servings: z.number().positive().max(20).optional().describe('for per_serving dishes (1 = standard serving)'),
  share: z.number().positive().max(1).optional().describe('fraction of a shared dish eaten, 0-1 (default 1)'),
  label: z.string().max(120).optional().describe('display name override; required for quick-add'),
  nutrients: z.record(z.string(), z.number()).optional().describe('quick-add only: { kcal, protein_g, ... } as the user stated them'),
  components: z.record(z.string(), z.number().min(0).max(5)).optional()
    .describe('source=recipe only: { component_key: multiplier }; 0 = absent, 1 = default, 2 = double, 0.5 = half (e.g. 50% sugar). Keys from get_food.'),
}).superRefine((it, ctx) => {
  // Compound V takes an item without a code as a quick-add whatever its source: only source user
  // may be one, so catalogue numbers are never replaced by the assistant's own.
  if (it.source === 'user') {
    if (!it.label || it.nutrients?.kcal === undefined) ctx.addIssue({ code: 'custom', message: 'a quick-add (source user) needs label and nutrients.kcal, as the user stated them' })
    if (it.code) ctx.addIssue({ code: 'custom', message: 'source user takes no code' })
  } else {
    if (!it.code) ctx.addIssue({ code: 'custom', message: `source ${it.source} needs a code from search_food` })
    if (it.nutrients) ctx.addIssue({ code: 'custom', message: 'nutrients are for quick-add only (source user)' })
  }
  if (it.components && it.source !== 'recipe') ctx.addIssue({ code: 'custom', message: 'components are for source recipe only' })
})
const mealFields = {
  meal_type: z.enum(MEAL_TYPES).optional(),
  eaten_at: z.string().max(40).optional().describe('ISO 8601 with offset; default now'),
  title: z.string().max(120).optional(),
  note: z.string().max(1000).optional(),
  confidence: z.number().min(0).max(1).optional(),
  question: z.string().max(500).optional().describe('an open question for the user: the meal is saved as pending'),
}

export const searchFood = {
  name: 'search_food',
  description: 'Search the food catalogue (Vietnamese dishes, Vietnamese ingredients, component recipes, OpenNutrition). Diacritics optional. Returns source + code, basis (per_100g | per_serving), nutrients and flags.',
  schema: {
    query: z.string().min(1).max(200),
    limit: z.number().int().min(1).max(50).optional(),
    sources: z.array(z.enum(NUTRITION_SOURCES)).max(5).optional(),
  },
  handler: async (p, ctx) => nutri('GET', '/api/foods/search', { query: { q: p.query, limit: p.limit ?? 10, sources: p.sources?.join(',') } }, ctx),
}

export const getFood = {
  name: 'get_food',
  description: 'Full detail of one food: every nutrient for NIN ingredients, the components (keys, defaults, ask_if_unsure) of a recipe.',
  schema: { source: z.enum(NUTRITION_SOURCES), code: z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/) },
  handler: async (p, ctx) => nutri('GET', `/api/foods/${p.source}/${encodeURIComponent(p.code)}`, {}, ctx),
}

export const lookupBarcode = {
  name: 'lookup_barcode',
  description: 'Find packaged foods by EAN-13 / UPC barcode.',
  schema: { barcode: z.string().regex(/^\d{6,14}$/) },
  handler: async (p, ctx) => nutri('GET', `/api/foods/barcode/${p.barcode}`, {}, ctx),
}

export const logMeal = {
  name: 'log_meal',
  description: 'Log a meal in the food diary. Set `question` when unsure: the meal is saved as pending and you ask the user.',
  schema: { items: z.array(item).min(1).max(30), ...mealFields },
  handler: async (p, ctx) => nutri('POST', '/api/meals', { body: p, level: 'apply' }, ctx),
}

export const updateMeal = {
  name: 'update_meal',
  description: 'Change a logged meal (e.g. after the user answers). `items` replaces all items; status logged clears the question.',
  schema: { meal_id: z.number().int().positive(), items: z.array(item).min(1).max(30).optional(), ...mealFields, status: z.enum(['logged', 'pending']).optional() },
  handler: async ({ meal_id, ...changes }, ctx) => nutri('PATCH', `/api/meals/${meal_id}`, { body: changes, level: 'apply' }, ctx),
}

export const deleteMeal = {
  name: 'delete_meal',
  description: 'Delete a meal from the food diary. Only with the user\'s explicit yes.',
  schema: { meal_id: z.number().int().positive() },
  handler: async ({ meal_id }, ctx) => {
    try {
      await nutri('DELETE', `/api/meals/${meal_id}`, { level: 'apply' }, ctx)
      return { deleted: true }
    } catch (e) {
      if (e.code === 'ENOTFOUND') return { deleted: false }
      throw e
    }
  },
}

export const getDay = {
  name: 'get_day',
  description: 'Meals, totals and pending questions for one day (YYYY-MM-DD).',
  schema: { day },
  handler: async (p, ctx) => nutri('GET', `/api/diary/${p.day}`, {}, ctx),
}

export const getRange = {
  name: 'get_range',
  description: 'Daily totals and the average logged day between two dates (at most 366 days).',
  schema: { start: day, end: day },
  handler: async (p, ctx) => nutri('GET', '/api/diary/range', { query: { start: p.start, end: p.end } }, ctx),
}

export const NUTRITION_TOOLS = [searchFood, getFood, lookupBarcode, logMeal, updateMeal, deleteMeal, getDay, getRange]
export const NUTRITION_TOOL_NAMES = new Set(NUTRITION_TOOLS.map(t => t.name))

/* Added to the server's instructions when the diary is offered (VietNutri compoundv/mcp.py). */
export const NUTRITION_INSTRUCTIONS = [
  'The food diary (search_food … get_range) is the user\'s nutrition log; Vietnamese dishes come first.',
  'From a meal photo: name every dish and drink and, per dish, which components are visible and which are absent (cơm tấm: cơm, sườn, bì, chả trứng, trứng ốp la).',
  'search_food for each (Vietnamese names, diacritics optional): source nin_dish (Viện Dinh dưỡng, per serving) for whole dishes, nin_ingredient (per 100 g) for components, opennutrition for packaged or Western food.',
  'Never invent nutrient numbers: every number comes from a catalogue food or from the user (quick-add nutrients only when the user states them).',
  'Component recipes (source recipe: cơm tấm, bánh mì thịt, cà phê sữa đá, trà sữa…): get_food shows the components; log with `components` from what the photo shows, e.g. {"bi": 0, "cha": 0} or {"duong": 0.5, "tran_chau": 0}. Components marked ask_if_unsure are the ones to ask about when the photo cannot tell.',
  'Portions: nin_dish values are the standard nationwide serving (its image field is the reference photo); scale with `servings`. Shared dishes: one item per dish with `share` = the part the user ate; rows flagged shared_dish are the whole dish, always set `share`.',
  'Log first, ask after: when unsure, log the best estimate with `question` set (the meal is pending), ask ONE short multiple-choice question, then update_meal with status logged.',
  'Reply with what was logged and the day\'s totals (get_day), with any data-quality flags.',
].join(' ')
