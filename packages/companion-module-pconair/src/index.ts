import {
  DEFAULT_TILE_LAYOUT,
  TILE_LIMITS,
  normalizeTileLayout,
  tileVariableDefinitions,
  tileVariableValues,
  type TileLayout,
} from './prompter-tiles.js'
import {
  InstanceBase,
  runEntrypoint,
  InstanceStatus,
  type SomeCompanionConfigField,
} from '@companion-module/base'
import { PcoClient, type PcoState, type Transport, type ScriptDocInfo } from './client.js'
import { VARIABLE_DEFINITIONS, stateToVariables } from './variables.js'
import { buildActions } from './actions.js'
import { buildFeedbacks } from './feedbacks.js'
import { buildPresets } from './presets.js'
import { playerVariableDefinitions, playerVariableValues, playerIdsSnapshot, webrtcSourcesSnapshot } from './players.js'
import { buildPackageDefinitions, parsePackageList, type PackageInfo } from './packages.js'
import type { PkgState } from './pkg-engine.js'
import upgradeScripts from './upgrades.js'

export interface Config {
  host: string
  port: number
  operator_pin: string
  polling_interval_ms: number
  /** Prompter text grid (prompter-tiles.ts). Absent in configs saved before it existed. */
  tile_rows?: number
  tile_cols?: number
  tile_chars?: number
}

function tileLayoutFrom(config: Partial<Config>): TileLayout {
  return normalizeTileLayout({ rows: config.tile_rows, cols: config.tile_cols, maxChars: config.tile_chars })
}

const PACKAGE_REFRESH_MS = 30_000
// Same cadence as the package list — the saved script library changes about
// as often as packages do (an admin editing it in Admin), never mid-cue.
const SCRIPT_DOCS_REFRESH_MS = 30_000

class PcOnAirInstance extends InstanceBase<Config> {
  private client: PcoClient | null = null
  private transport: Transport = null
  private state: Partial<PcoState> = {}
  private pkgStates = new Map<string, PkgState>()
  private packages: PackageInfo[] = []
  private packagesSnapshot = ''
  private pkgDefs: ReturnType<typeof buildPackageDefinitions> | null = null
  private pkgRefreshTimer: NodeJS.Timeout | null = null
  private tickTimer: NodeJS.Timeout | null = null
  // Saved Google Doc script library (design doc
  // 2026-09-21-prompter-drive-scripts-design.md, section 6), for the
  // prompter_load_doc_preset dropdown — refreshed on the same
  // poll-diff-reregister pattern as refreshPackages() below.
  private scriptDocs: ScriptDocInfo[] = []
  private scriptDocsSnapshot = ''
  private scriptDocsRefreshTimer: NodeJS.Timeout | null = null
  private tileLayout: TileLayout = DEFAULT_TILE_LAYOUT
  private playersSnapshot = ''
  private webrtcSnapshot = ''

  async init(config: Config): Promise<void> {
    this.tileLayout = tileLayoutFrom(config)
    this.registerDefinitions()
    this.updateStatus(InstanceStatus.Connecting)
    this.setVariableValues({ connection_status: 'connecting', connected: '0', transport: '' })
    this.startClient(config)
    this.pkgRefreshTimer = setInterval(() => {
      void this.refreshPackages()
    }, PACKAGE_REFRESH_MS)
    this.scriptDocsRefreshTimer = setInterval(() => {
      void this.refreshScriptDocs()
    }, SCRIPT_DOCS_REFRESH_MS)
    void this.refreshScriptDocs()
    // 1 s display tick for running package countdowns (game clocks, timers).
    this.tickTimer = setInterval(() => {
      if (this.pkgDefs?.needsTick()) {
        this.setVariableValues(this.pkgDefs.computeVariableValues())
      }
    }, 1000)
  }

  async destroy(): Promise<void> {
    if (this.pkgRefreshTimer) clearInterval(this.pkgRefreshTimer)
    if (this.tickTimer) clearInterval(this.tickTimer)
    if (this.scriptDocsRefreshTimer) clearInterval(this.scriptDocsRefreshTimer)
    this.pkgRefreshTimer = null
    this.tickTimer = null
    this.scriptDocsRefreshTimer = null
    this.client?.destroy()
    this.client = null
  }

  async configUpdated(config: Config): Promise<void> {
    this.client?.destroy()
    this.client = null
    this.transport = null
    // Drop everything the old host told us — otherwise its slide counts, cue
    // names and scores sit on the buttons until the new host sends a snapshot.
    this.state = {}
    this.playersSnapshot = ''
    this.webrtcSnapshot = ''
    this.pkgStates.clear()
    // The text grid's size decides which tile variables and presets exist.
    this.tileLayout = tileLayoutFrom(config)
    this.registerDefinitions()
    this.updateStatus(InstanceStatus.Connecting)
    this.pushAllVariables()
    this.setVariableValues({ connection_status: 'connecting' })
    this.startClient(config)
    this.checkFeedbacks()
  }

  getConfigFields(): SomeCompanionConfigField[] {
    return [
      {
        type: 'static-text',
        id: 'info',
        width: 12,
        label: 'Information',
        value:
          'Controls PConAir over the LAN (WebSocket + HTTP). The PConAir machine must allow this host in its IP allowlist.',
      },
      {
        type: 'textinput',
        id: 'host',
        label: 'Host',
        default: '127.0.0.1',
        width: 8,
        tooltip: 'IP address or hostname of the PConAir machine',
      },
      {
        type: 'number',
        id: 'port',
        label: 'Port',
        default: 8080,
        min: 1,
        max: 65535,
        width: 4,
        tooltip: 'PConAir server port (Settings → Network; default 8080)',
      },
      {
        type: 'textinput',
        id: 'operator_pin',
        label: 'Operator PIN (optional)',
        default: '',
        width: 6,
        tooltip: 'Only needed for the HTTP fallback when the WebSocket is unavailable',
      },
      {
        type: 'number',
        id: 'polling_interval_ms',
        label: 'HTTP Polling Interval (ms)',
        default: 1000,
        min: 250,
        max: 30000,
        width: 6,
        tooltip: 'Fallback polling interval if the WebSocket is unavailable',
      },
      {
        type: 'static-text',
        id: 'tiles_info',
        width: 12,
        label: 'Prompter text on buttons',
        value:
          'Lays the script out across a grid of keys, starting at the line on the reading marker. Add the "Prompter Text" presets, one per key. The defaults fit a Stream Deck Studio (2 rows of 16).',
      },
      {
        type: 'number',
        id: 'tile_rows',
        label: 'Text rows',
        default: DEFAULT_TILE_LAYOUT.rows,
        min: TILE_LIMITS.rows.min,
        max: TILE_LIMITS.rows.max,
        width: 4,
      },
      {
        type: 'number',
        id: 'tile_cols',
        label: 'Keys per row',
        default: DEFAULT_TILE_LAYOUT.cols,
        min: TILE_LIMITS.cols.min,
        max: TILE_LIMITS.cols.max,
        width: 4,
      },
      {
        type: 'number',
        id: 'tile_chars',
        label: 'Characters per key',
        default: DEFAULT_TILE_LAYOUT.maxChars,
        min: TILE_LIMITS.maxChars.min,
        max: TILE_LIMITS.maxChars.max,
        width: 4,
        tooltip: 'Fewer characters means bigger text on each key',
      },
    ]
  }

  // ── wiring ────────────────────────────────────────────────────────────────

  private registerDefinitions(): void {
    this.pkgDefs = buildPackageDefinitions(this.packages, {
      getPkgState: (id) => this.pkgStates.get(id) ?? {},
      patchPkg: async (id, patch) => {
        if (!this.client) throw new Error('not connected')
        await this.client.patchPackageState(id, patch)
      },
      postTransportVerb: async (id, renderId, verb) => {
        if (!this.client) throw new Error('not connected')
        await this.client.postTransportVerb(id, renderId, verb)
      },
      clearAllTransport: async (id) => {
        if (!this.client) throw new Error('not connected')
        await this.client.clearAllTransport(id)
      },
      log: (level, msg) => this.log(level, msg),
    })

    this.setActionDefinitions({
      ...buildActions({
        dispatch: this.sendAction.bind(this),
        gscPost: async (path, body) => {
          if (!this.client) throw new Error('not connected')
          return this.client.httpPost(path, body)
        },
        getApp: () => this.state,
        log: (level, msg) => this.log(level, msg),
        getScriptDocs: () => this.scriptDocs,
      }),
      ...this.pkgDefs.actions,
    })
    this.setFeedbackDefinitions({
      ...buildFeedbacks(
        () => this.state,
        () => this.transport !== null
      ),
      ...this.pkgDefs.feedbacks,
    })
    this.setVariableDefinitions([
      ...VARIABLE_DEFINITIONS,
      ...tileVariableDefinitions(this.tileLayout),
      ...playerVariableDefinitions(this.state.players ?? {}),
      ...this.pkgDefs.variableDefs,
    ])
    this.setPresetDefinitions(buildPresets(this.scriptDocs, this.tileLayout))
    this.pushAllVariables()
  }

  private startClient(config: Config): void {
    this.client = new PcoClient({
      host: config.host || '127.0.0.1',
      port: config.port || 8080,
      operatorPin: config.operator_pin || '',
      pollingIntervalMs: Math.max(250, config.polling_interval_ms || 1000),
      onAppState: (patch, replace) => {
        this.state = replace ? patch : { ...this.state, ...patch }
        // Player variables/feedback choices are dynamic: re-register when the set changes.
        const playersSnapshot = playerIdsSnapshot(this.state.players ?? {})
        const webrtcSnapshot = webrtcSourcesSnapshot(this.state.webrtcSources)
        if (playersSnapshot !== this.playersSnapshot || webrtcSnapshot !== this.webrtcSnapshot) {
          this.playersSnapshot = playersSnapshot
          this.webrtcSnapshot = webrtcSnapshot
          this.registerDefinitions()
        }
        this.pushAllVariables()
        this.checkFeedbacks()
      },
      onPackageState: (pkgId, state) => {
        this.pkgStates.set(pkgId, state)
        if (this.pkgDefs) this.setVariableValues(this.pkgDefs.computeVariableValues())
        this.checkFeedbacks()
      },
      onTransportChange: (transport) => {
        this.transport = transport
        // Surface the degraded HTTP path distinctly: on that transport state is
        // polled, not pushed, and actions need the operator PIN to be set.
        if (transport === 'ws') {
          this.updateStatus(InstanceStatus.Ok)
        } else if (transport === 'http') {
          this.updateStatus(InstanceStatus.UnknownWarning, 'WebSocket unavailable — polling over HTTP')
        } else {
          this.updateStatus(InstanceStatus.ConnectionFailure)
        }
        this.pushAllVariables()
        this.checkFeedbacks()
        if (transport !== null) {
          void this.refreshPackages()
          void this.refreshScriptDocs()
        }
      },
      log: (level, msg) => this.log(level, msg),
    })
    this.client.start()
  }

  /**
   * Load the package list (with declarative Companion interfaces) and
   * re-register definitions when it changed — packages dropped into PConAir
   * become controllable without restarting Companion.
   */
  private async refreshPackages(): Promise<void> {
    if (!this.client || this.transport === null) return
    try {
      const body = await this.client.httpGet('/api/packages')
      const packages = parsePackageList(body)
      const snapshot = JSON.stringify(packages)
      this.client.setPackageSubscriptions(packages.map((p) => p.id))
      if (snapshot === this.packagesSnapshot) return
      this.packagesSnapshot = snapshot
      this.packages = packages
      for (const id of Array.from(this.pkgStates.keys())) {
        if (!packages.some((p) => p.id === id)) this.pkgStates.delete(id)
      }
      this.registerDefinitions()
      this.log('info', `Loaded ${packages.length} package interface(s): ${packages.map((p) => p.id).join(', ') || '(none)'}`)
    } catch (err) {
      this.log('debug', `Package refresh failed: ${(err as Error).message}`)
    }
  }

  /**
   * Load the saved Google Doc script library and re-register action
   * definitions when it changed, so `prompter_load_doc_preset`'s dropdown
   * tracks the library without a Companion restart — same poll-diff-
   * reregister shape as refreshPackages() above.
   *
   * `GET /api/prompter/docs` accepts the operator PIN (`requireOperatorOrPin`,
   * `src/main/routes/prompter.ts`), same as the transport routes, so this
   * poll works cookie-less. A 401 would still mean a stale/wrong PIN — logged
   * at debug level like any other unreachable poll rather than surfaced as a
   * connection error.
   */
  private async refreshScriptDocs(): Promise<void> {
    if (!this.client || this.transport === null) return
    try {
      const docs = await this.client.getScriptDocs()
      const snapshot = JSON.stringify(docs)
      if (snapshot === this.scriptDocsSnapshot) return
      this.scriptDocsSnapshot = snapshot
      this.scriptDocs = docs
      this.registerDefinitions()
      this.log('info', `Loaded ${docs.length} saved script(s): ${docs.map((d) => d.name).join(', ') || '(none)'}`)
    } catch (err) {
      this.log('debug', `Script doc library refresh failed: ${(err as Error).message}`)
    }
  }

  private pushAllVariables(): void {
    this.setVariableValues({
      ...stateToVariables(this.state, this.transport !== null, this.transport),
      ...tileVariableValues(this.state, this.tileLayout),
      ...playerVariableValues(this.state.players ?? {}),
      ...(this.pkgDefs ? this.pkgDefs.computeVariableValues() : {}),
    })
  }

  private async sendAction(actionId: string, params: Record<string, unknown>): Promise<void> {
    if (!this.client) {
      this.log('warn', 'Action triggered but client not initialised')
      return
    }
    await this.client.sendAction(actionId, params)
  }
}

runEntrypoint(PcOnAirInstance, upgradeScripts)
