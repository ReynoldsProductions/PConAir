import WebSocket from 'ws'

/**
 * Connection layer for the PConAir Companion module.
 *
 * Primary transport: cookie-less WebSocket to /ws?companion=1 (LAN,
 * IP-allowlist-gated server-side — same trust model as the GSC-compat HTTP
 * endpoints). The server pushes the full AppState on connect, state patches on
 * every change, and per-package state for subscribed `package:<id>` namespaces.
 *
 * Fallback: HTTP polling of GET /api/status and per-package state while the
 * WebSocket is down.
 */

// AppState as the module consumes it — a superset-tolerant shape.
export interface SlidesStateLike {
  deckId: string
  deckTitle: string
  slideIndex: number // 0-based
  slideCount: number
  isLoading: boolean
  deckUrl: string | null
  backupDeckUrl: string | null
  backupLoaded: boolean
  notes: string
  notesOpen: boolean
  offlineMode: boolean
  cacheWarmed: boolean
  contentKind: 'slides' | 'url' | 'none'
}

export interface PcoState {
  currentMode: string
  currentUrl: string | null
  currentPreset: { id: string; name: string } | null
  slides: SlidesStateLike | null
  mediaLibrary: {
    activeItemId: string | null
    activeItemName: string | null
    slideshow: {
      running: boolean
      paused: boolean
      itemIds: string[]
      position: number
      intervalSec: number
      transition: 'cut' | 'fade'
    } | null
  } | null
  abState: {
    activeInstance: 'A' | 'B'
    instanceA: { url: string | null; isLoading: boolean; isReady: boolean } | null
    instanceB: { url: string | null; isLoading: boolean; isReady: boolean } | null
  }
  connectionStatus: { webSocketClients: number; companionConnected: boolean; adminShowLocked: boolean }
  reliability: { panicActive: boolean }
  tunnel: { enabled: boolean; status: string; url: string | null; pinRequired: boolean; lastError: string | null }
  renderOutputs: Record<string, { bg: string; chromaColor: string; claimedOutput: string | null }>
  /** Paired network players (spec 25), keyed by playerId. */
  players: Record<
    string,
    {
      id: string
      name: string
      status: 'online' | 'degraded' | 'offline'
      outputs: Array<{ index: number; showing: string | null }>
    }
  >
  /** Saved WebRTC (VDO.Ninja) sources (spec 25 §3.12). Absent from older PConAir builds. */
  webrtcSources?: Array<{ id: string; name: string }>
  stageTimer: {
    overlayEnabled: boolean
    overlayPosition: string
    overlaySize: number
    roomId: string | null
    configured: boolean
  }
  /**
   * Where the talent is reading, as an offset into `prompter.script`
   * (`PrompterReadingState`, src/shared/types.ts). Absent from PConAir builds
   * older than the reading-position feature.
   */
  prompterReading?: {
    charIndex: number | null
    source: 'primary' | 'display' | null
    reporters: number
  }
  prompter: {
    enabled: boolean
    scrolling: boolean
    speed: number
    fontSize: number
    script?: string
    mirrorX?: boolean
    mirrorY?: boolean
    /**
     * Google Doc script source (design doc
     * 2026-09-21-prompter-drive-scripts-design.md, section 2). Superset of
     * `PrompterDocState` (`src/shared/types.ts`) — only the fields the
     * Companion module's variables/feedbacks need. `staged` is carried only
     * as presence, never as text: un-taken copy must never reach Companion
     * any more than it reaches the talent display.
     */
    doc?: {
      name: string | null
      status: 'idle' | 'fetching' | 'ready' | 'error'
      staged: { words: number } | null
      loadedAt: number | null
      error: { code: string; message: string } | null
    } | null
  } | null
  graphics: {
    scoreboard: {
      teamA: string
      teamB: string
      scoreA: number
      scoreB: number
      quarter: string
      gameClock: string
      gameClockRunning: boolean
      shotClock: number
      shotClockRunning: boolean
      possession: 'a' | 'b' | null
      foulsA: number
      foulsB: number
      timeoutsA: number
      timeoutsB: number
    } | null
    lowerThirds: {
      left: {
        visible: boolean
        name: string
        title: string
        subtitle: string | null
        theme: string
        animationStyle: string
        logoEnabled: boolean
        logoAssetId: string | null
      } | null
      right: {
        visible: boolean
        name: string
        title: string
        subtitle: string | null
        theme: string
        animationStyle: string
        logoEnabled: boolean
        logoAssetId: string | null
      } | null
    } | null
  } | null
  watchdog: {
    programUnresponsive: boolean
    programUnresponsiveSecs: number
    memoryPressure: boolean
    memoryPressurePct: number
  } | null
  background: { presetId: string | null; presetName: string | null; type: string; value: string } | null
  displays: Array<{ id: string; name: string; isPrimary: boolean }> | null
}

/** One saved script as served by GET /api/prompter/docs. */
export interface ScriptDocInfo {
  id: string
  name: string
  docUrl: string
  description: string
}

/** Parse the GET /api/prompter/docs response defensively, mirroring parsePackageList (packages.ts). */
export function parseScriptDocList(body: Record<string, unknown>): ScriptDocInfo[] {
  const raw = Array.isArray(body.docs) ? (body.docs as Array<Record<string, unknown>>) : []
  return raw
    .filter((d) => typeof d.id === 'string')
    .map((d) => ({
      id: String(d.id),
      name: typeof d.name === 'string' ? d.name : String(d.id),
      docUrl: typeof d.docUrl === 'string' ? d.docUrl : '',
      description: typeof d.description === 'string' ? d.description : '',
    }))
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/**
 * How the module is currently reaching PConAir.
 * - `ws`   — WebSocket: state is pushed, actions need no PIN.
 * - `http` — degraded: state is polled, actions need the operator PIN.
 * - `null` — unreachable.
 */
export type Transport = 'ws' | 'http' | null

export interface ClientConfig {
  host: string
  port: number
  /** Only used for the authenticated HTTP fallback (POST /api/action). */
  operatorPin: string
  pollingIntervalMs: number
  onAppState: (state: Partial<PcoState>, replace: boolean) => void
  onPackageState: (pkgId: string, state: Record<string, unknown>) => void
  onTransportChange: (transport: Transport) => void
  log: (level: LogLevel, msg: string) => void
}

export class PcoClient {
  private config: ClientConfig
  private ws: WebSocket | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDelay = 1000
  private destroyed = false
  private wsConnected = false
  private transport: Transport = null
  private packageIds: string[] = []

  constructor(config: ClientConfig) {
    this.config = config
  }

  start(): void {
    this.destroyed = false
    this.connectWs()
  }

  destroy(): void {
    this.destroyed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.ws) {
      this.ws.terminate()
      this.ws = null
    }
  }

  get connected(): boolean {
    return this.transport !== null
  }

  /** Fire onTransportChange only on an actual change (the instance re-registers on every call). */
  private setTransport(next: Transport): void {
    if (next === this.transport) return
    this.transport = next
    this.config.onTransportChange(next)
  }

  /** Subscribe to package state namespaces (resubscribed on every reconnect). */
  setPackageSubscriptions(pkgIds: string[]): void {
    const added = pkgIds.filter((id) => !this.packageIds.includes(id))
    this.packageIds = [...pkgIds]
    if (this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      for (const id of added) {
        this.ws.send(JSON.stringify({ type: 'subscribe', namespace: `package:${id}` }))
      }
    }
  }

  /** Dispatch a PConAir action (WebSocket preferred, HTTP /api/action fallback). */
  async sendAction(actionId: string, params: Record<string, unknown>): Promise<void> {
    if (this.wsConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'action', action_id: actionId, params }))
      return
    }
    try {
      const pinQ = this.config.operatorPin ? `?operator_pin=${encodeURIComponent(this.config.operatorPin)}` : ''
      const res = await fetch(`${this.httpBase()}/api/action${pinQ}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action_id: actionId, params }),
      })
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null
        this.config.log('warn', `Action ${actionId} failed: ${body?.error?.message ?? res.status}`)
      }
    } catch (err) {
      this.config.log('warn', `HTTP action failed: ${String(err)}`)
    }
  }

  /**
   * POST to a cookie-less endpoint (GSC-compat actions, package state patches).
   * Resolves with the parsed body; throws with the server's error message on
   * non-200 (matching the GSC module's behaviour of surfacing response.error).
   */
  async httpPost(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.httpBase()}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const err = json.error
      const msg =
        typeof err === 'string'
          ? err
          : typeof err === 'object' && err !== null && 'message' in err
            ? String((err as { message: unknown }).message)
            : `HTTP ${res.status}`
      throw new Error(msg)
    }
    return json
  }

  async httpGet(path: string): Promise<Record<string, unknown>> {
    const res = await fetch(`${this.httpBase()}${path}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as Record<string, unknown>
  }

  /**
   * The saved Google Doc script library (design doc section 6), for the
   * `prompter_load_doc_preset` dropdown. `GET /api/prompter/docs` uses the
   * same `requireOperatorOrPin` pattern as the transport routes
   * (`src/main/routes/packages.ts`, `src/main/routes/prompter.ts`), so the
   * PIN attached here is honoured cookie-less.
   */
  async getScriptDocs(): Promise<ScriptDocInfo[]> {
    const pinQ = this.config.operatorPin ? `?operator_pin=${encodeURIComponent(this.config.operatorPin)}` : ''
    const body = await this.httpGet(`/api/prompter/docs${pinQ}`)
    return parseScriptDocList(body)
  }

  /** Patch a package's state (cookie-less, shared path with control UIs). */
  async patchPackageState(pkgId: string, patch: Record<string, unknown>): Promise<void> {
    await this.httpPost(`/api/packages/${encodeURIComponent(pkgId)}/state`, patch)
  }

  /**
   * Dispatch a transport verb (spec 15). Unlike patchPackageState, the
   * transport routes require operator auth — the same PIN query fallback
   * sendAction() uses over HTTP, since this module has no session cookie.
   */
  async postTransportVerb(pkgId: string, renderId: string, verb: string): Promise<void> {
    const pinQ = this.config.operatorPin ? `?operator_pin=${encodeURIComponent(this.config.operatorPin)}` : ''
    await this.httpPost(
      `/api/packages/${encodeURIComponent(pkgId)}/transport/${encodeURIComponent(renderId)}/${encodeURIComponent(verb)}${pinQ}`,
      {}
    )
  }

  /** Clear every transport-managed render in a package (spec 15). */
  async clearAllTransport(pkgId: string): Promise<void> {
    const pinQ = this.config.operatorPin ? `?operator_pin=${encodeURIComponent(this.config.operatorPin)}` : ''
    await this.httpPost(`/api/packages/${encodeURIComponent(pkgId)}/transport/clear-all${pinQ}`, {})
  }

  private httpBase(): string {
    return `http://${this.config.host}:${this.config.port}`
  }

  private wsUrl(): string {
    return `ws://${this.config.host}:${this.config.port}/ws?companion=1`
  }

  private connectWs(): void {
    if (this.destroyed) return
    try {
      const ws = new WebSocket(this.wsUrl())
      this.ws = ws

      ws.on('open', () => {
        this.reconnectDelay = 1000
        this.wsConnected = true
        if (this.pollTimer) {
          clearInterval(this.pollTimer)
          this.pollTimer = null
        }
        for (const id of this.packageIds) {
          ws.send(JSON.stringify({ type: 'subscribe', namespace: `package:${id}` }))
        }
        this.setTransport('ws')
        this.config.log('info', `Connected to PConAir at ${this.config.host}:${this.config.port}`)
      })

      ws.on('message', (raw: Buffer) => {
        try {
          const msg = JSON.parse(raw.toString()) as {
            type: string
            payload?: unknown
            namespace?: string
            state?: Record<string, unknown>
          }
          if (msg.type === 'state' && typeof msg.namespace === 'string' && msg.state) {
            const m = /^package:(.+)$/.exec(msg.namespace)
            if (m) this.config.onPackageState(m[1], msg.state)
          } else if (msg.type === 'state' && msg.payload) {
            this.config.onAppState(msg.payload as Partial<PcoState>, true)
          } else if (msg.type === 'state_patch' && msg.payload) {
            this.config.onAppState(msg.payload as Partial<PcoState>, false)
          } else if (msg.type === 'error' && msg.payload) {
            this.config.log('debug', `Server error: ${JSON.stringify(msg.payload)}`)
          }
        } catch {
          /* ignore malformed */
        }
      })

      ws.on('close', () => {
        this.wsConnected = false
        this.ws = null
        if (!this.destroyed) {
          this.setTransport(null)
          this.config.log('warn', 'WebSocket closed; polling over HTTP until it returns')
          this.startHttpFallback()
          this.scheduleReconnect()
        }
      })

      ws.on('error', (err: Error) => {
        this.config.log('debug', `WebSocket error: ${err.message}`)
        // close fires after error
      })
    } catch (err) {
      this.config.log('error', `Failed to create WebSocket: ${String(err)}`)
      this.startHttpFallback()
      this.scheduleReconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.destroyed && !this.wsConnected) {
        this.connectWs()
      }
    }, this.reconnectDelay)
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, 30000)
  }

  private startHttpFallback(): void {
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      void this.httpPoll()
    }, this.config.pollingIntervalMs)
    void this.httpPoll()
  }

  private async httpPoll(): Promise<void> {
    if (this.wsConnected) {
      if (this.pollTimer) {
        clearInterval(this.pollTimer)
        this.pollTimer = null
      }
      return
    }
    try {
      const state = await this.httpGet('/api/status')
      this.setTransport('http')
      this.config.onAppState(state as Partial<PcoState>, true)
      for (const id of this.packageIds) {
        try {
          const r = await this.httpGet(`/api/packages/${encodeURIComponent(id)}/state`)
          if (r.state) this.config.onPackageState(id, r.state as Record<string, unknown>)
        } catch {
          /* package may be gone; list refresh will catch it */
        }
      }
    } catch {
      this.setTransport(null)
    }
  }
}
