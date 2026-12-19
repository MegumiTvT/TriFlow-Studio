import fs from 'node:fs'
import path from 'node:path'

// Cordis loads this only for the current headless run. Do not persist images in message history.
export function apply(ctx) {
  const images = JSON.parse(process.env.TRIFLOW_IMAGES || '[]')
  ctx.on('llm/stream', async function* (options, next) {
    const msg = options.messages.findLast(m=>m.role==='user')
    if (!msg || !images.length) return yield* next()
    const original = msg.content
    try {
      const store = ctx.get('attachments')
      if (!store) throw Error('UNSUPPORTED_CONTENT')
      const blocks = []
      for (const image of images) {
        const attachment = await store.saveImage({data:fs.readFileSync(image.path),mediaType:image.mime,name:path.basename(image.path)})
        blocks.push({type:'image',attachment})
      }
      msg.content = [...original,...blocks]
      yield* next()
    } finally { msg.content = original }
  })
}
