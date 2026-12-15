// Optional native Rust N-API loader for dsh-go-colab (`rust/colab-dash-fast`).
// Transparently returns null when the platform binary is absent or COLAB_DASH_FORCE_JS=1.

import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

let cachedAddon = undefined

function candidatePaths() {
  const rustDir = join(__dirname, '..', 'rust', 'colab-dash-fast')
  return [
    process.env.COLAB_DASH_NATIVE_PATH || null,
    join(rustDir, 'colab-dash-fast.node'),
    join(rustDir, `colab-dash-fast.${process.platform}-${process.arch}.node`),
    join(rustDir, 'target', 'release', 'colab_dash_fast.node'),
  ].filter(Boolean)
}

/** Load the Rust N-API addon if present and not disabled via COLAB_DASH_FORCE_JS=1. */
export function getNativeAddon() {
  if (process.env.COLAB_DASH_FORCE_JS === '1') return null
  if (cachedAddon !== undefined) return cachedAddon
  for (const p of candidatePaths()) {
    if (!existsSync(p)) continue
    try {
      const mod = require(p)
      if (
        mod &&
        typeof mod.aggregateJsonlBuffer === 'function' &&
        typeof mod.aggregateHistoryDir === 'function' &&
        typeof mod.computeBurnWindow === 'function'
      ) {
        cachedAddon = mod
        return cachedAddon
      }
    } catch {
      // Incompatible ABI/arch — fall back cleanly to pure JS.
    }
  }
  cachedAddon = null
  return null
}

/** Reset cached loader state (used by tests toggling COLAB_DASH_FORCE_JS). */
export function resetNativeCache() {
  cachedAddon = undefined
}

export function isNativeActive() {
  return getNativeAddon() !== null
}
