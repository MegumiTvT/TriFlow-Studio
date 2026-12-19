// Dynamic, privacy-safe provider metadata extraction for DeepSeek Harness.
// No hardcoded personal domains or credentials.
function slug(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'group'
}

function modelIdOf(m) {
  return typeof m === 'string' ? m : (m && typeof m.id === 'string' ? m.id : '')
}

function routes(rows, validate) {
  const profiles = new Map()
  for (const row of rows || []) {
    if (row && row.id === 'llm-pi-ai') {
      for (const [key, p] of Object.entries(row.config?.providers || {})) {
        profiles.set(key, p)
      }
    }
  }
  const available = new Map()
  const usedIds = new Set()
  for (const [provider, p] of profiles.entries()) {
    if (!p || typeof p !== 'object' || !p.baseURL) continue
    try {
      const url = new URL(p.baseURL)
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) continue
      if (url.protocol === 'http:' && !['127.0.0.1', 'localhost'].includes(url.hostname)) continue
      if (typeof validate === 'function') validate(p)
      const list = Array.isArray(p.models) ? p.models : []
      for (const rawModel of list) {
        const modelId = modelIdOf(rawModel)
        if (!modelId) continue
        let id = slug(provider)
        if (list.length > 1 || usedIds.has(id)) id = slug(provider + '-' + modelId)
        let uniqueId = id
        let idx = 2
        while (usedIds.has(uniqueId)) uniqueId = id + '-' + idx++
        usedIds.add(uniqueId)
        available.set(uniqueId, {
          id: uniqueId,
          name: provider,
          provider,
          providerHost: url.host,
          modelId,
          profile: { ...p, models: [rawModel] }
        })
      }
    } catch {
      /* Malformed provider entry must not break other providers. */
    }
  }
  return available
}

function publicGroups(entries) {
  const list = Array.isArray(entries) ? entries : []
  return list
    .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.model === 'string')
    .map((item, idx) => ({
      id: item.id,
      name: String(item.name || item.id).slice(0, 60),
      providerHost: String(item.providerHost || '').slice(0, 120),
      model: String(item.model).slice(0, 120),
      source: item.source === 'custom' ? 'custom' : 'dsh',
      isDefault: Boolean(item.isDefault ?? idx === 0)
    }))
}

module.exports = { routes, publicGroups }
