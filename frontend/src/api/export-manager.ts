import { listRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'

// 复核清单导出请求登记表。
// 每次点击「导出CSV清单」都会登记一条请求，并在点击当下按当前筛选范围
// 抓取数据快照：慢网速下动态导入的导出模块迟迟未到达时，另一个标签页
// 新登记的版本不会改变早先请求要出的文件；稍后再次导出才会带上新版本。
// 登记表持久化在 localStorage，离开页面（返回概览再进入列表）后，
// 早先发起、尚未完成的请求仍能继续完成，并保留「是否已出过文件」的痕迹。

export type ExportStatus = 'pending' | 'done' | 'failed'

export type ExportRequest = {
  id: string
  moduleKey: string
  moduleName: string
  filters: Record<string, string>
  snapshot: EntryRow[]
  status: ExportStatus
  /** 已经实际产出过清单文件（即便后来共用资源加载失败，痕迹也保留） */
  producedFile: boolean
  errorMessage: string
  createdAt: number
  finishedAt: number | null
}

const STORAGE_KEY = 'build-trace-desk:exports'
const MAX_RECORDS = 50

type Listener = (requests: ExportRequest[]) => void
const listeners = new Set<Listener>()
const inflight = new Map<string, Promise<void>>()

function readStore(): ExportRequest[] {
  if (typeof window === 'undefined' || !window.localStorage) return []
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as ExportRequest[]) : []
  } catch {
    return []
  }
}

function writeStore(requests: ExportRequest[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(requests.slice(-MAX_RECORDS)))
  for (const listener of listeners) listener(readStore())
}

export function subscribeExportRequests(listener: Listener): () => void {
  listeners.add(listener)
  if (typeof window !== 'undefined') {
    // 其他标签页更新登记表时同步刷新本页视图。
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) listener(readStore())
    }
    window.addEventListener('storage', onStorage)
    return () => {
      listeners.delete(listener)
      window.removeEventListener('storage', onStorage)
    }
  }
  return () => listeners.delete(listener)
}

export function listExportRequests(moduleKey?: string): ExportRequest[] {
  const all = readStore()
  return moduleKey ? all.filter((item) => item.moduleKey === moduleKey) : all
}

function patchRequest(id: string, patch: Partial<ExportRequest>): void {
  const next = readStore().map((item) => (item.id === id ? { ...item, ...patch } : item))
  writeStore(next)
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID()
  return `export-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * 登记一条导出请求。
 * 快照在登记当下同步抓取，之后另一个标签页写入的数据不会串进这份清单。
 * 返回的 Promise 不依赖任何页面组件：路由切走后请求仍会跑完并落盘结果。
 */
export function registerExportRequest(
  moduleKey: string,
  moduleName: string,
  filters: Record<string, string>,
): ExportRequest {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  const rows = listRows(moduleKey)
  const snapshot =
    pairs.length === 0
      ? [...rows]
      : rows.filter((row) =>
          pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
        )
  const request: ExportRequest = {
    id: makeId(),
    moduleKey,
    moduleName,
    filters: Object.fromEntries(pairs),
    snapshot,
    status: 'pending',
    producedFile: false,
    errorMessage: '',
    createdAt: Date.now(),
    finishedAt: null,
  }
  writeStore([...readStore(), request])
  return request
}

/**
 * 跑一条导出请求：按需加载 CSV 导出模块（网络慢时这里会等待），
 * 用登记时的快照生成清单并触发下载。
 */
export function runExportRequest(requestId: string): Promise<void> {
  const existing = inflight.get(requestId)
  if (existing) return existing
  const task = (async () => {
    try {
      // 动态 import：CSV 操作代码只在真正导出时才下载，概览首屏不含这块脚本。
      // 加载失败（共用资源出错）同样会被捕获并把请求标记为 failed。
      const { downloadSnapshot } = await import('@/api/csv-export')
      const request = readStore().find((item) => item.id === requestId)
      if (!request) throw new Error('导出请求已不存在')
      downloadSnapshot(request.moduleKey, request.snapshot)
      patchRequest(requestId, { status: 'done', producedFile: true, errorMessage: '', finishedAt: Date.now() })
    } catch (error) {
      // 共用资源（csv-export 块）加载失败也会走到这里；
      // producedFile 保持原值，界面据此区分该请求此前是否已经出过文件。
      patchRequest(requestId, {
        status: 'failed',
        errorMessage: error instanceof Error ? error.message : '导出失败',
        finishedAt: Date.now(),
      })
      throw error
    } finally {
      inflight.delete(requestId)
    }
  })()
  inflight.set(requestId, task)
  // 页面切走时未捕获的拒绝不应变成控制台未处理异常：失败状态已经落盘，
  // 用户回到列表后能看到失败记录并手动重试。
  task.catch(() => undefined)
  return task
}

/** 登记并立即发起一次导出。 */
export function requestExport(
  moduleKey: string,
  moduleName: string,
  filters: Record<string, string>,
): ExportRequest {
  const request = registerExportRequest(moduleKey, moduleName, filters)
  void runExportRequest(request.id)
  return request
}

/**
 * 重试一条失败的请求：沿用原请求的模块与筛选条件，重新按当前数据抓取快照，
 * 因此重试只产出一份对应当前审查范围的清单（并会包含期间新登记的版本）。
 */
export function retryExport(requestId: string): ExportRequest | null {
  const original = readStore().find((item) => item.id === requestId)
  if (!original) return null
  return requestExport(original.moduleKey, original.moduleName, original.filters)
}
