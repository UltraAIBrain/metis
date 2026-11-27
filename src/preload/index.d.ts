import type { MetisApi } from './index'

declare global {
  interface Window {
    metis: MetisApi
  }
}

export {}
