// The food diary tools (nutrition-tools.js) against a stand-in Compound V server: the service
// headers carry the request's profile, the token's nutrition level is checked before any call,
// errors come back as codes, and the tools are listed only when configured and granted.
import { describe, test, expect, afterEach, beforeEach } from 'vitest'
import { z } from 'zod'
import http from 'node:http'
import { withProfile } from '../src/state.js'
import { buildServer, toolAllowed, TOOL_NEEDS, ALL_TOOLS } from '../src/server.js'
import { NUTRITION_TOOLS, NUTRITION_WRITE_LIMIT, _resetNutritionWindow, nutritionConfigured } from '../src/nutrition-tools.js'

const T = Object.fromEntries(NUTRITION_TOOLS.map(t => [t.name, t]))
let srv
afterEach(() => srv?.close())
beforeEach(() => _resetNutritionWindow())

function stub(answer = () => [200, { ok: true }]) {
  const hits = []
  srv = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, svc: req.headers['x-compoundv-service'], user: req.headers['x-compoundv-user'], body: body ? JSON.parse(body) : undefined })
      const [code, out] = answer(req)
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(code === 204 ? '' : JSON.stringify(out))
    })
  })
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ env: { COMPOUNDV_URL: `http://127.0.0.1:${srv.address().port}/`, COMPOUNDV_SERVICE_SECRET: 's3cret' }, hits })))
}
const as = (scopes, fn, id = 'u_1') => withProfile({ state: null, user: { id, name: 'x' }, scopes }, fn)

describe('nutrition tools', () => {
  test('a read carries the secret and the profile id, with the query', async () => {
    const { env, hits } = await stub(() => [200, { results: [{ code: 'VPF-1' }] }])
    const out = await as({ nutrition: 'view' }, () => T.search_food.handler({ query: 'cơm tấm', sources: ['nin_dish', 'recipe'] }, { env }))
    expect(out.results[0].code).toBe('VPF-1')
    expect(hits[0]).toMatchObject({ method: 'GET', svc: 's3cret', user: 'u_1' })
    const u = new URL(hits[0].url, 'http://x')
    expect(u.pathname).toBe('/api/foods/search')
    expect(Object.fromEntries(u.searchParams)).toEqual({ q: 'cơm tấm', limit: '10', sources: 'nin_dish,recipe' })
  })

  test('writes need apply, checked before anything is sent', async () => {
    const { env, hits } = await stub(() => [201, { id: 7, origin: 'claude' }])
    const meal = { items: [{ source: 'nin_dish', code: 'VPF-1', servings: 1 }], meal_type: 'lunch' }
    await expect(as({ nutrition: 'view' }, () => T.log_meal.handler(meal, { env }))).rejects.toMatchObject({ code: 'ESCOPE' })
    await expect(as({ workouts: 'apply' }, () => T.get_day.handler({ day: '2026-11-16' }, { env }))).rejects.toMatchObject({ code: 'ESCOPE' })
    expect(hits).toEqual([])
    expect(await as({ nutrition: 'apply' }, () => T.log_meal.handler(meal, { env }))).toEqual({ id: 7, origin: 'claude' })
    expect(hits[0]).toMatchObject({ method: 'POST', url: '/api/meals', body: meal })
  })

  test('update sends the changes without the id; delete maps 204 and 404', async () => {
    const { env, hits } = await stub(req => (req.method === 'DELETE' ? (req.url.endsWith('/9') ? [204] : [404, { error: 'not found' }]) : [200, { id: 9 }]))
    await as({ nutrition: 'apply' }, () => T.update_meal.handler({ meal_id: 9, status: 'logged' }, { env }))
    expect(hits[0]).toMatchObject({ method: 'PATCH', url: '/api/meals/9', body: { status: 'logged' } })
    expect(await as({ nutrition: 'apply' }, () => T.delete_meal.handler({ meal_id: 9 }, { env }))).toEqual({ deleted: true })
    expect(await as({ nutrition: 'apply' }, () => T.delete_meal.handler({ meal_id: 10 }, { env }))).toEqual({ deleted: false })
  })

  test('errors are codes the assistant can read', async () => {
    const { env } = await stub(req => (req.url.includes('range') ? [400, { error: 'at most 366 days' }] : req.url.includes('barcode') ? [401, {}] : [500, {}]))
    await expect(as(null, () => T.get_range.handler({ start: '2025-01-01', end: '2026-12-01' }, { env }))).rejects.toMatchObject({ code: 'EINVALID', message: 'at most 366 days' })
    await expect(as(null, () => T.lookup_barcode.handler({ barcode: '8934563138165' }, { env }))).rejects.toMatchObject({ code: 'EAUTH' })
    await expect(as(null, () => T.get_day.handler({ day: '2026-11-16' }, { env }))).rejects.toMatchObject({ code: 'EAPI' })
    await expect(as(null, () => T.get_day.handler({ day: '2026-11-16' }, { env: {} }))).rejects.toMatchObject({ code: 'ENOCONFIG' })
    srv.close()
    await expect(as(null, () => T.get_day.handler({ day: '2026-11-16' }, { env }))).rejects.toMatchObject({ code: 'EUNREACHABLE' })
  })

  test('a profile id Compound V would refuse is never sent', async () => {
    const { env, hits } = await stub()
    await expect(as(null, () => T.get_day.handler({ day: '2026-11-16' }, { env }), 'a/b')).rejects.toMatchObject({ code: 'EPROFILE' })
    expect(hits).toEqual([])
  })

  test('writes are capped per profile per hour', async () => {
    const { env } = await stub(() => [200, { id: 1 }])
    for (let i = 0; i < NUTRITION_WRITE_LIMIT; i++) await as(null, () => T.update_meal.handler({ meal_id: 1, note: 'x' }, { env }))
    await expect(as(null, () => T.update_meal.handler({ meal_id: 1 }, { env }))).rejects.toMatchObject({ code: 'ERATE' })
    // another profile has its own hour
    await as(null, () => T.update_meal.handler({ meal_id: 1 }, { env }), 'u_2')
  })
})

describe('item rules', () => {
  const items = z.object(T.log_meal.schema).shape.items
  const ok = v => items.safeParse([v]).success
  test('catalogue numbers are never replaced by the assistant own numbers', () => {
    expect(ok({ source: 'nin_dish', code: 'VPF-1', servings: 1 })).toBe(true)
    expect(ok({ source: 'nin_dish', label: 'Phở', nutrients: { kcal: 400 } })).toBe(false)
    expect(ok({ source: 'nin_dish', code: 'VPF-1', nutrients: { kcal: 1 } })).toBe(false)
    expect(ok({ source: 'user', label: 'Bánh', nutrients: { kcal: 250 } })).toBe(true)
    expect(ok({ source: 'user', label: 'Bánh' })).toBe(false)
    expect(ok({ source: 'recipe', code: 'com-tam', components: { bi: 0, suon: 5 } })).toBe(true)
    expect(ok({ source: 'recipe', code: 'com-tam', components: { suon: 6 } })).toBe(false)
    expect(ok({ source: 'nin_dish', code: 'VPF-1', components: { x: 0 } })).toBe(false)
  })
})

describe('which diary tools are offered', () => {
  const names = server => Object.keys(server._registeredTools)
  const env = { COMPOUNDV_URL: 'http://nutri:8790', COMPOUNDV_SERVICE_SECRET: 'x' }
  test('every diary tool has a need at the nutrition level', () => {
    for (const t of NUTRITION_TOOLS) expect(TOOL_NEEDS[t.name]?.[0]).toBe('nutrition')
    expect(ALL_TOOLS.filter(t => TOOL_NEEDS[t.name]?.[0] === 'nutrition')).toHaveLength(8)
    expect(toolAllowed('get_day', { nutrition: 'view' })).toBe(true)
    expect(toolAllowed('log_meal', { nutrition: 'view' })).toBe(false)
    expect(toolAllowed('search_food', { workouts: 'apply' })).toBe(false)
  })
  test('only with a Compound V server configured, and only what the token holds', () => {
    expect(nutritionConfigured(env)).toBe(true)
    expect(names(buildServer({ scopes: { nutrition: 'apply' }, env: {} }))).toEqual([])
    const view = names(buildServer({ scopes: { nutrition: 'view', workouts: 'view' }, env }))
    expect(view).toContain('get_day')
    expect(view).not.toContain('log_meal')
    expect(view).toContain('list_workouts')
    expect(names(buildServer({ scopes: { workouts: 'view' }, env }))).not.toContain('search_food')
    expect(names(buildServer({ scopes: null, env }))).toContain('delete_meal')
  })
})
