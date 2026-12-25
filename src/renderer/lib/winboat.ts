import { assert } from "@vueuse/core";
import { ref, watch, type Ref } from "vue";
import YAML from "yaml";
import type { ComposeConfig, CustomAppCallbacks, GuestServerVersion, Metrics, WinApp } from "../../types";
import { AppIcons } from "../data/appicons";
import { InternalApps } from "../data/internalapps";
import { getFreeRDP } from "../utils/getFreeRDP";
import { guestAuthHeaders, guestServerUpdateZipPath } from "../utils/guestServer";
import { setIntervalImmediately } from "../utils/interval";
import { createLogger } from "../utils/log";
import { openLink } from "../utils/openLink";
import { MultiMonitorMode, WinboatConfig } from "./config";
import { HOST_QMP_PORT, HOST_RDP_PORT, NOVNC_URL, WINBOAT_API_URL, WINBOAT_DIR, WINBOAT_UPDATE_URL } from "./constants";
import { ContainerRuntimes, createContainer } from "./containers/common";
import { ContainerManager, ContainerStatus, isStaleContainerError } from "./containers/container";
import { ExecFileAsyncError } from "./exec-helper";
import { QMPManager } from "./qmp";
import { syncNativeDesktopEntries, slugify } from "./native-desktop";

const { ipcRenderer }: typeof import("electron") = require("electron");

const nodeFetch: typeof import("node-fetch").default = require("node-fetch");
const fs: typeof import("fs") = require("node:fs");
const path: typeof import("path") = require("node:path");
const os: typeof import("os") = require("node:os");
const { promisify }: typeof import("util") = require("node:util");
const { exec }: typeof import("child_process") = require("node:child_process");

const execAsync = promisify(exec);
const USAGE_PATH = path.join(WINBOAT_DIR, "appUsage.json");
export const logger = createLogger(path.join(WINBOAT_DIR, "winboat.log"));

enum CustomAppCommands {
    NOVNC_COMMAND = "NOVNC_COMMAND",
}

const presetApps: WinApp[] = [
    {
        Name: "⚙️ Windows Desktop",
        Icon: AppIcons[InternalApps.WINDOWS_DESKTOP],
        Source: "internal",
        Path: InternalApps.WINDOWS_DESKTOP,
        Args: "",
        Usage: 0,
    },
    {
        Name: "⚙️ Windows Explorer",
        Icon: AppIcons[InternalApps.WINDOWS_EXPLORER],
        Source: "internal",
        Path: "%windir%\\explorer.exe",
        Args: "",
        Usage: 0,
    },
    {
        Name: "⚙️ Windows Settings",
        Icon: AppIcons[InternalApps.WINDOWS_SETTINGS],
        Source: "internal",
        Path: "%windir%\\explorer.exe",
        Args: "ms-settings:",
        Usage: 0,
    },
    {
        Name: "🖥️ Browser Display",
        Icon: AppIcons[InternalApps.NOVNC_BROWSER],
        Source: "internal",
        Path: CustomAppCommands.NOVNC_COMMAND,
        Args: "",
        Usage: 0,
    },
];

/**
 * The stock RDP args that apply to all app launches by default
 */
const stockArgs = [
    "/cert:ignore",
    "+clipboard",
    "/sound:sys:pulse",
    "/microphone:sys:pulse",
    "/floatbar",
    "/compression",
    "/sec:tls",
    "-grab-keyboard",
    "-grab-mouse",
    "/mouse:grab:off",
    "+async-update",
    "+async-channels",
];

/**
 * Returns second/original param if first is undefined or null, else first/test param
 */
const useOriginalIfUndefinedOrNull = (test: string | undefined, original: string) => {
    return test ?? original;
};

/**
 * For specifying custom behavior when launching an app (e.g. novnc)
 * Maps a {@link WinApp.Path} to a callback, which is called in {@link Winboat.launchApp} if specified
 */
const customAppCallbacks: CustomAppCallbacks = {
    [CustomAppCommands.NOVNC_COMMAND]: () => {
        openLink(NOVNC_URL);
    },
};


/**
 * Stops any running FreeRDP client: SIGTERM, wait up to 2 s for them to exit, then SIGKILL the survivors.
 */
/**
 * FreeRDP sends the PHYSICAL key (evdev keycode -> RDP scancode) and ignores the XKB layout options, so a macOS-style
 * remap on the host (`ctrl:swap_lwin_lctl`, Cmd<->Ctrl) does not reach Windows: the physical Cmd key arrives there as the
 * Windows key. In a RemoteApp session that opens an invisible Start/Search flyout which steals the keyboard focus and
 * covers the app ("the keyboard stops answering", "something invisible on top of the window"). With that remap active,
 * the Windows keys are sent as Ctrl so Cmd behaves like Ctrl, as it does on the host.
 */
function macLikeKeyRemapArgs(): string[] {
    try {
        const { execFileSync } = require("node:child_process") as typeof import("child_process");
        const opts = execFileSync("gsettings", ["get", "org.gnome.desktop.input-sources", "xkb-options"], {
            encoding: "utf8",
            timeout: 2000,
        });
        if (/ctrl:swap_lwin_lctl|ctrl:swap_rwin_rctl/.test(opts)) {
            // 0x15B / 0x15C = left / right Windows key, 0x1D = Left Ctrl (FreeRDP rejects 0x11D as a remap value)
            return ["/kbd:remap:0x15B=0x1D,remap:0x15C=0x1D"];
        }
    } catch (_) {}
    return [];
}

async function terminateStaleFreeRDP() {
    const { execSync } = require("node:child_process") as typeof import("child_process");
    const alive = () => {
        try {
            return execSync("pgrep -x xfreerdp3 -x xfreerdp || true", { encoding: "utf8" }).trim() !== "";
        } catch (_) {
            return false;
        }
    };
    if (!alive()) return;
    execSync("killall -15 xfreerdp3 xfreerdp 2>/dev/null || true");
    for (let i = 0; i < 20 && alive(); i++) {
        await new Promise(r => setTimeout(r, 100));
    }
    if (alive()) {
        logger.warn("FreeRDP did not exit after SIGTERM, sending SIGKILL");
        execSync("killall -9 xfreerdp3 xfreerdp 2>/dev/null || true");
        await new Promise(r => setTimeout(r, 200));
    }
}

const GUEST_HYGIENE_MARKER = path.join(WINBOAT_DIR, "guest-hygiene-v1");

/**
 * Applies the RemoteApp session hygiene registry values to guests that were installed before they were part of
 * RDPApps.reg (the Guest Server Updater does not exist in those guests, so nothing else can deliver them):
 *  - UseShellAppRuntimeRemoteApp=0: Windows stops re-opening the apps of the last session / startup apps as extra,
 *    unrequested windows at logon (seen: a Seafari window and several Notepad windows stacked over the requested app);
 *  - RemoteAppEmptySessionDisconnectTimeout=2: the session is disconnected shortly after its last window closes.
 * It runs once, through a hidden PowerShell RemoteApp, and the guest itself writes a marker file into the shared
 * folder (\\host.lan\Data = the user's home) when both values are really set. Effective from the next Windows boot.
 */
async function ensureGuestSessionHygiene(freeRDP: { file: string; defaultArgs: string[] }, credentials: string[]) {
    if (fs.existsSync(GUEST_HYGIENE_MARKER)) return;
    // Give up after 3 unconfirmed attempts (e.g. the shared folder is not available in this guest): each attempt can
    // delay the launch by a few seconds, so it must not repeat forever.
    const attemptsFile = path.join(WINBOAT_DIR, "guest-hygiene-attempts");
    let attempts = 0;
    try {
        attempts = parseInt(fs.readFileSync(attemptsFile, "utf8"), 10) || 0;
    } catch (_) {}
    if (attempts >= 3) return;
    const home = os.homedir();
    const rel = path.relative(home, GUEST_HYGIENE_MARKER);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
        logger.warn("Pulsar Windows data dir is outside the home dir, cannot verify guest hygiene marker");
        return;
    }
    const unc = "\\\\host.lan\\Data\\" + rel.split(path.sep).join("\\");
    const ps = [
        "$ErrorActionPreference='SilentlyContinue'",
        "$p='HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services'",
        "$t='HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server'",
        "if(-not (Test-Path $p)){New-Item -Path $p -Force | Out-Null}",
        "Set-ItemProperty -Path $p -Name UseShellAppRuntimeRemoteApp -Value 0 -Type DWord",
        "Set-ItemProperty -Path $t -Name RemoteAppEmptySessionDisconnectTimeout -Value 2 -Type DWord",
        "if(((Get-ItemProperty $p).UseShellAppRuntimeRemoteApp -eq 0) -and ((Get-ItemProperty $t).RemoteAppEmptySessionDisconnectTimeout -eq 2)){Set-Content -Path '" + unc + "' -Value ok}",
    ].join("; ");
    const encoded = Buffer.from(ps, "utf16le").toString("base64");
    const args = [
        ...credentials,
        "/cert:ignore",
        "/sec:tls",
        "/audio-mode:none",
        "-wallpaper",
        `/app:program:C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe,name:Pulsar setup,cmd:-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${encoded}`,
    ];
    try {
        fs.writeFileSync(attemptsFile, String(attempts + 1));
    } catch (_) {}
    logger.info("Applying RemoteApp session hygiene to the guest (one time)");
    const { spawn } = require("node:child_process") as typeof import("child_process");
    const child = spawn(freeRDP.file, freeRDP.defaultArgs.concat(args), { stdio: "ignore" });
    for (let i = 0; i < 80 && !fs.existsSync(GUEST_HYGIENE_MARKER); i++) {
        await new Promise(r => setTimeout(r, 250));
    }
    try {
        child.kill("SIGTERM");
    } catch (_) {}
    if (fs.existsSync(GUEST_HYGIENE_MARKER)) {
        logger.info("Guest session hygiene applied (takes effect from the next Windows start)");
    } else {
        logger.warn("Could not confirm the guest session hygiene values; will retry on the next launch");
    }
}

/**
 * Appends the output of a FreeRDP run to rdp-debug.log (only in RDP debug mode)
 */
function writeRdpDebugLog(stdout: string, stderr: string) {
    try {
        const file = path.join(WINBOAT_DIR, "rdp-debug.log");
        fs.appendFileSync(file, `\n===== ${new Date().toISOString()} =====\n${stdout}\n${stderr}\n`);
    } catch (e) {
        logger.warn("Could not write rdp-debug.log:", e);
    }
}

const QMP_WAIT_MS = 2000;
const FETCH_TIMEOUT = 1000;
const GUEST_ONLINE_TIMEOUT_MS = 60_000;

class AppManager {
    appCache: WinApp[] = [];
    appUsageCache: { [key: string]: number } = {};
    readonly #wbConfig: WinboatConfig | null = null;

    constructor() {
        if (!fs.existsSync(USAGE_PATH)) {
            fs.writeFileSync(USAGE_PATH, "{}");
        }

        this.#wbConfig = WinboatConfig.getInstance();
    }

    async updateAppCache(options: { forceRead?: boolean } = {}) {
        const res = await nodeFetch(`${WINBOAT_API_URL}/apps`, { headers: guestAuthHeaders() });
        const newApps = (await res.json()) as WinApp[];
        newApps.push(...presetApps, ...this.#wbConfig!.config.customApps);

        if (this.appCache.length == newApps.length && !options.forceRead) return;

        for (const appIdx in newApps) {
            newApps[appIdx].Usage = this.appCache.find(app => app.Name == newApps[appIdx].Name)?.Usage || 0;
            this.appUsageCache[newApps[appIdx].Name] = newApps[appIdx].Usage;
        }

        this.appCache = newApps;
        // Synchronize .desktop shortcuts with GNOME / Linux application menu
        syncNativeDesktopEntries(this.appCache).catch(err => {
            logger.error(`Error syncing native desktop entries: ${err}`);
        });
    }

    async getApps(): Promise<WinApp[]> {
        if (this.appCache.length > 0) {
            return this.appCache;
        }

        // Get the usage object that's on the disk
        const fsUsage = Object.entries(JSON.parse(fs.readFileSync(USAGE_PATH, "utf-8"))) as any[];
        this.appCache = [];

        // Populate appCache with dummy WinApp object containing data from the disk
        for (const element of fsUsage) {
            this.appCache.push({
                ...presetApps[0],
                Name: element[0],
                Usage: element[1],
            });
        }

        await this.updateAppCache({ forceRead: true });

        const appCacheHumanReadable = this.appCache.map(obj => {
            const res = { ...obj } as any;
            delete res.Icon;
            return res;
        });

        logger.info(`AppCache: ${JSON.stringify(appCacheHumanReadable, null, 4)}`);

        return this.appCache;
    }

    incrementAppUsage(app: WinApp) {
        app.Usage!++;
        this.appUsageCache[app.Name]++;
    }

    async writeToDisk() {
        fs.writeFileSync(USAGE_PATH, JSON.stringify(this.appUsageCache));
    }

    /**
     * Adds a custom app to WinBoat's application list
     * @param name Name of the app
     * @param path Path of the app
     * @param args Args of the app
     * @param icon Icon of the app
     */
    async addCustomApp(name: string, path: string, args: string, icon: string) {
        const customWinApp: WinApp = {
            Name: name,
            Path: path,
            Args: args,
            Icon: icon,
            Source: "custom",
            Usage: 0,
        };
        this.appCache.push(customWinApp);
        this.appUsageCache[name] = 0;
        await this.writeToDisk();
        this.#wbConfig!.config.customApps = this.#wbConfig!.config.customApps.concat(customWinApp);
        syncNativeDesktopEntries(this.appCache).catch(err => {
            logger.error(`Error syncing native desktop entries: ${err}`);
        });
    }

    async updateCustomApp(oldName: string, updatedApp: { Name: string; Path: string; Args: string; Icon: string }) {
        this.appCache = this.appCache.map(app => (app.Name === oldName ? { ...app, ...updatedApp } : app));

        // update appUsage if name changed
        if (oldName !== updatedApp.Name) {
            this.appUsageCache[updatedApp.Name] = this.appUsageCache[oldName] ?? 0;
            delete this.appUsageCache[oldName];
        }

        // update persisted app config
        this.#wbConfig!.config.customApps = this.#wbConfig!.config.customApps.map(app =>
            app.Name == oldName ? { ...app, ...updatedApp } : app,
        );

        await this.writeToDisk();
    }

    /**
     * Removes a custom app from WinBoat's application list
     * @param app The app to remove
     */
    async removeCustomApp(app: WinApp) {
        this.appCache = this.appCache.filter(a => a.Name !== app.Name);
        this.appUsageCache = Object.fromEntries(Object.entries(this.appUsageCache).filter(([key]) => key !== app.Name));
        await this.writeToDisk();
        this.#wbConfig!.config.customApps = this.#wbConfig!.config.customApps.filter(a => a.Name !== app.Name);
    }
}

export class Winboat {
    private static instance: Winboat | null = null;
    // Update Intervals
    #healthInterval: NodeJS.Timeout | null = null;
    #metricsInverval: NodeJS.Timeout | null = null;
    #rdpConnectionStatusInterval: NodeJS.Timeout | null = null;
    #qmpInterval: NodeJS.Timeout | null = null;

    // Variables
    isOnline: Ref<boolean> = ref(false);
    isUpdatingGuestServer: Ref<boolean> = ref(false);
    containerStatus: Ref<ContainerStatus> = ref(ContainerStatus.EXITED);
    containerActionLoading: Ref<boolean> = ref(false);
    rdpConnected: Ref<boolean> = ref(false);
    metrics: Ref<Metrics> = ref<Metrics>({
        cpu: {
            usage: 0,
            frequency: 0,
        },
        ram: {
            used: 0,
            total: 0,
            percentage: 0,
        },
        disk: {
            used: 0,
            total: 0,
            percentage: 0,
        },
    });
    readonly #wbConfig: WinboatConfig | null = null;
    appMgr: AppManager | null = null;
    qmpMgr: QMPManager | null = null;
    containerMgr: ContainerManager | null = null;

    static getInstance() {
        Winboat.instance ??= new Winboat();
        return Winboat.instance;
    }

    private constructor() {
        this.#wbConfig = WinboatConfig.getInstance();
        this.containerMgr = createContainer(this.#wbConfig.config.containerRuntime);

        // This is a special interval which will never be destroyed
        setInterval(async () => {
            const _containerStatus = await this.containerMgr!.getStatus();

            if (_containerStatus !== this.containerStatus.value) {
                // ERROR is explicitly set, so don't overwrite it from periodic polling.
                // Keep it until the next user action.
                if (this.containerStatus.value !== ContainerStatus.ERROR) {
                    this.containerStatus.value = _containerStatus;
                    logger.info(`Winboat Container state changed to ${_containerStatus}`);

                    if (_containerStatus === ContainerStatus.RUNNING) {
                        await this.createAPIIntervals();
                    } else {
                        await this.destroyAPIIntervals();
                    }
                }
            }
        }, 1000);

        this.appMgr = new AppManager();

        if (ipcRenderer) {
            ipcRenderer.on("launch-app-request", async (_event: any, target: string) => {
                logger.info(`IPC received launch-app-request for: ${target}`);
                await this.launchAppByNameOrPath(target);
            });
            ipcRenderer.send("pulsar-ready");
        }
    }

    /**
     * Creates the intervals which rely on the Winboat Guest API.
     */
    async createAPIIntervals() {
        logger.info("Creating Winboat API intervals...");
        const HEALTH_WAIT_MS = 1000;
        const METRICS_WAIT_MS = 1000;
        const RDP_STATUS_WAIT_MS = 1000;

        // *** Health Interval ***
        // Make sure we don't have any existing intervals
        if (this.#healthInterval) {
            clearInterval(this.#healthInterval);
            this.#healthInterval = null;
        }

        this.#healthInterval = setInterval(async () => {
            const _isOnline = await this.getHealth();
            if (_isOnline !== this.isOnline.value) {
                this.isOnline.value = _isOnline;
                logger.info(`Winboat Guest API went ${this.isOnline.value ? "online" : "offline"}`);

                if (this.isOnline.value) {
                    await this.checkVersionAndUpdateGuestServer();
                }
            }
        }, HEALTH_WAIT_MS);

        // *** Metrics Interval ***
        // Make sure we don't have any existing intervals
        if (this.#metricsInverval) {
            clearInterval(this.#metricsInverval);
            this.#metricsInverval = null;
        }

        this.#metricsInverval = setInterval(async () => {
            // If the guest is offline or updating, don't bother checking metrics
            if (!this.isOnline.value || this.isUpdatingGuestServer.value) return;
            this.metrics.value = await this.getMetrics();
        }, METRICS_WAIT_MS);

        // *** RDP Connection Status Interval ***
        // Make sure we don't have any existing intervals
        if (this.#rdpConnectionStatusInterval) {
            clearInterval(this.#rdpConnectionStatusInterval);
            this.#rdpConnectionStatusInterval = null;
        }

        this.#rdpConnectionStatusInterval = setInterval(async () => {
            // If the guest is offline or updating, don't bother checking RDP status
            if (!this.isOnline.value || this.isUpdatingGuestServer.value) return;

            // If RDP monitoring is disabled, don't check status, just set it to false
            if (!this.#wbConfig?.config.rdpMonitoringEnabled) {
                this.rdpConnected.value = false;
                return;
            }

            // Check RDP status
            const _rdpConnected = await this.getRDPConnectedStatus();
            if (_rdpConnected !== this.rdpConnected.value) {
                this.rdpConnected.value = _rdpConnected;
                logger.info(`RDP connection status changed to ${_rdpConnected ? "connected" : "disconnected"}`);
            }
        }, RDP_STATUS_WAIT_MS);

        // *** QMP Interval ***
        // Make sure we don't have any existing intervals
        if (this.#qmpInterval) {
            clearInterval(this.#qmpInterval);
            this.#qmpInterval = null;
        }

        // TODO: Remove if statement once this feature gets rolled out.
        if (this.#wbConfig?.config.experimentalFeatures) {
            this.createQMPInterval();
        }
    }

    /**
     * Destroys the intervals which rely on the Winboat Guest API.
     * This is called when the container is in any state other than Running.
     */
    async destroyAPIIntervals() {
        logger.info("Destroying Winboat API intervals...");
        if (this.#healthInterval) {
            clearInterval(this.#healthInterval);
            this.#healthInterval = null;
            // Side-effect: Set isOnline to false
            this.isOnline.value = false;
        }

        if (this.#metricsInverval) {
            clearInterval(this.#metricsInverval);
            this.#metricsInverval = null;
        }

        if (this.#rdpConnectionStatusInterval) {
            clearInterval(this.#rdpConnectionStatusInterval);
            this.#rdpConnectionStatusInterval = null;
            // Side-effect: Set rdpConnected to false
            this.rdpConnected.value = false;
        }

        if (this.#qmpInterval) {
            clearInterval(this.#qmpInterval);
            this.#qmpInterval = null;

            // Side effect: We must destroy the QMP Manager
            try {
                if (this.qmpMgr && (await this.qmpMgr.isAlive())) {
                    this.qmpMgr.qmpSocket.destroy();
                }
                this.qmpMgr = null;
                logger.info("[destroyAPIIntervals] QMP Manager destroyed because container is no longer running");
            } catch (e) {
                logger.error("[destroyAPIIntervals] Failed to destroy QMP Manager");
                logger.error(e);
            }
        }
    }

    async getHealth() {
        // If /health returns 200, then the guest is ready
        try {
            const res = await nodeFetch(`${WINBOAT_API_URL}/health`, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
            return res.status === 200;
        } catch {
            return false;
        }
    }

    async getMetrics() {
        const res = await nodeFetch(`${WINBOAT_API_URL}/metrics`, {
            headers: guestAuthHeaders(),
            signal: AbortSignal.timeout(FETCH_TIMEOUT),
        });
        const metrics = (await res.json()) as Metrics;
        return metrics;
    }

    async getRDPConnectedStatus() {
        const res = await nodeFetch(`${WINBOAT_API_URL}/rdp/status`, {
            headers: guestAuthHeaders(),
            signal: AbortSignal.timeout(FETCH_TIMEOUT),
        });
        const status = (await res.json()) as { rdpConnected: boolean };
        return status.rdpConnected;
    }

    static readCompose(composePath: string): ComposeConfig {
        const composeFile = fs.readFileSync(composePath, "utf-8");
        const composeContents = YAML.parse(composeFile) as ComposeConfig;
        return composeContents;
    }

    getCredentials() {
        const compose = Winboat.readCompose(this.containerMgr!.composeFilePath);
        return {
            username: compose.services.windows.environment.USERNAME,
            password: compose.services.windows.environment.PASSWORD,
        };
    }

    async #connectQMPManager() {
        try {
            this.qmpMgr = await QMPManager.createConnection("127.0.0.1", HOST_QMP_PORT).catch(e => {
                logger.error(e);
                throw e;
            });
            const capabilities = await this.qmpMgr.executeCommand("qmp_capabilities");
            assert("return" in capabilities);

            const commands = await this.qmpMgr.executeCommand("query-commands");
            // @ts-ignore property "result" already exists due to assert
            assert(commands.return.every(x => "name" in x));
        } catch (e) {
            logger.error("There was an error connecting to QMP");
            logger.error(e);
        }
    }

    createQMPInterval() {
        logger.info("[createQMPInterval] Creating new QMP Interval");
        this.#qmpInterval = setIntervalImmediately(async () => {
            if (!this.#wbConfig?.config.experimentalFeatures) {
                clearInterval(this.#qmpInterval!);
                this.#qmpInterval = null;
                logger.info("[QMPInterval] Destroying self because experimentalFeatures was turned off");
            }

            // If QMP already exists and healthy, we're good
            if (this.qmpMgr && (await this.qmpMgr.isAlive())) return;

            // Otherwise, connect to it since the container is alive but
            // QMP either doesn't exist or is disconnected
            await this.#connectQMPManager();
            logger.info("[QMPInterval] Created new QMP Manager");
        }, QMP_WAIT_MS);
    }

    /**
     * Recreates the WinBoat container from its existing compose file.
     * This is used to recover from a stale/malfunctioning container, e.g. one
     * that references a passed-through USB device that no longer exists on
     * the host, which prevents it from being started normally.
     * @note Mirrors the manual workaround of `container rm` + `compose up`.
     */
    async recreateContainer() {
        logger.warn("[recreateContainer] Recreating WinBoat container from its compose file...");
        await this.containerMgr!.remove();
        await this.containerMgr!.compose("up");
        logger.info("[recreateContainer] Successfully recreated WinBoat container");
    }

    async startContainer() {
        logger.info("Starting WinBoat container...");
        this.containerActionLoading.value = true;

        try {
            // Start the container if it exists and recreate it if starting it runs into an error
            // If there is no container, create it from the compose file
            if (await this.containerMgr!.exists()) {
                try {
                    await this.containerMgr!.container("start");
                } catch (e) {
                    if (isStaleContainerError(e)) {
                        logger.warn(
                            "[startContainer] Container appears to be stale/malfunctioning (e.g. a stale USB passthrough reference). Attempting to recreate it...",
                        );
                        await this.recreateContainer();
                    } else {
                        throw e;
                    }
                }
                logger.info("Successfully started WinBoat container");
            } else {
                try {
                    await this.containerMgr!.compose("up");
                    const recreated = await this.containerMgr!.exists();

                    if (recreated) {
                        logger.info("Successfully recreated the WinBoat container from the existing compose file");
                    } else {
                        logger.error(
                            "Failed to recreate the WinBoat container: it still doesn't exist after 'compose up'",
                        );
                    }
                } catch (e) {
                    logger.error("Failed to recreate the WinBoat container from the existing compose file");
                    logger.error(e);
                    throw e;
                }
            }
        } catch (e) {
            logger.error("There was an error performing the container action.");
            logger.error(e);
            this.containerStatus.value = ContainerStatus.ERROR;
            throw e;
        } finally {
            this.containerActionLoading.value = false;
        }
    }

    async stopContainer() {
        logger.info("Stopping WinBoat container...");
        this.containerActionLoading.value = true;
        try {
            await this.containerMgr!.container("stop");
            logger.info("Successfully stopped WinBoat container");
        } finally {
            this.containerActionLoading.value = false;
        }
    }

    async restartContainer() {
        logger.info("Restarting WinBoat container...");
        this.containerActionLoading.value = true;
        try {
            try {
                await this.containerMgr!.container("restart");
            } catch (e) {
                if (isStaleContainerError(e)) {
                    logger.warn(
                        "[restartContainer] Container appears to be stale/malfunctioning (e.g. a stale USB passthrough reference). Attempting to recreate it...",
                    );
                    await this.recreateContainer();
                } else {
                    throw e;
                }
            }
            logger.info("Successfully restarted WinBoat container");
        } catch (e) {
            logger.error("There was an error restarting the container.");
            logger.error(e);
            this.containerStatus.value = ContainerStatus.ERROR;
            throw e;
        } finally {
            this.containerActionLoading.value = false;
        }
    }

    async pauseContainer() {
        logger.info("Pausing WinBoat container...");
        this.containerActionLoading.value = true;
        try {
            await this.containerMgr!.container("pause");
            logger.info("Successfully paused WinBoat container");
        } finally {
            this.containerActionLoading.value = false;
        }
    }

    async unpauseContainer() {
        logger.info("Unpausing WinBoat container...");
        this.containerActionLoading.value = true;
        try {
            await this.containerMgr!.container("unpause");
            logger.info("Successfully unpaused WinBoat container");
        } finally {
            this.containerActionLoading.value = false;
        }
    }

    // TODO: refactor / possibly remove this
    /**
        Replaces the compose file, and and updates the container.
        @note Use {@link ContainerManager.writeCompose} in case only disk write is needed
    */
    async replaceCompose(composeConfig: ComposeConfig) {
        logger.info("Going to replace compose config");
        this.containerActionLoading.value = true;

        const composeFilePath = this.containerMgr!.composeFilePath;

        // 0. Stop the current container if it's online
        if (this.containerStatus.value === ContainerStatus.RUNNING) {
            await this.stopContainer();
        }

        // 1. Compose down the current container
        await this.containerMgr!.compose("down");

        // 2. Create a backup directory if it doesn't exist
        const backupDir = path.join(WINBOAT_DIR, "backup");

        if (!fs.existsSync(backupDir)) {
            fs.mkdirSync(backupDir);
            logger.info(`Created compose backup dir: ${backupDir}`);
        }

        // 3. Move the current compose file to backup
        const backupFile = `${Date.now()}-${path.basename(this.containerMgr!.composeFilePath)}`;
        fs.renameSync(composeFilePath, path.join(backupDir, backupFile));
        logger.info(`Backed up current compose at: ${path.join(backupDir, backupFile)}`);

        // 4. Write new compose file
        this.containerMgr!.writeCompose(composeConfig);
        logger.info(`Wrote new compose file to: ${composeFilePath}`);

        // 5. Deploy the container with the new compose file
        await this.containerMgr!.compose("up");

        logger.info("Replace compose config completed, successfully deployed new container");

        this.containerActionLoading.value = false;
    }

    async resetWinboat() {
        console.info("Resetting Winboat...");

        // 1. Stop container
        await this.stopContainer();
        console.info("Stopped container");

        // 2. Remove the container

        await this.containerMgr!.remove();
        console.info("Removed container");

        // 3. Remove the container volume or folder
        const compose = Winboat.readCompose(this.containerMgr!.composeFilePath);
        const storage = compose.services.windows.volumes.find(vol => vol.includes("/storage"));
        if (storage?.startsWith("data:")) {
            if (this.#wbConfig?.config.containerRuntime !== ContainerRuntimes.DOCKER) {
                logger.error("Volume not supported on podman runtime");
            }
            // In this case we have a volume (legacy)
            await execAsync("docker volume rm winboat_data");
            console.info("Removed volume");
        } else {
            const storageFolder = storage?.split(":").at(0) ?? null;
            if (storageFolder && fs.existsSync(storageFolder)) {
                fs.rmSync(storageFolder, { recursive: true, force: true });
                console.info(`Removed storage folder at ${storageFolder}`);
            } else {
                console.warn("Storage folder does not exist, skipping removal");
            }
        }

        // 4. Remove WinBoat directory
        fs.rmSync(WINBOAT_DIR, { recursive: true, force: true });
        console.info(`Removed ${WINBOAT_DIR}`);
        console.info("So long and thanks for all the fish!");
    }

    private static launchingApps = new Set<string>();

    async launchAppByNameOrPath(target: string) {
        const cleanTarget = target.trim().replace(/^["']|["']$/g, "");
        if (Winboat.launchingApps.has(cleanTarget.toLowerCase())) {
            logger.info(`App "${target}" is already being launched, skipping duplicate request.`);
            return;
        }
        Winboat.launchingApps.add(cleanTarget.toLowerCase());
        setTimeout(() => Winboat.launchingApps.delete(cleanTarget.toLowerCase()), 3000);

        logger.info(`Requested launchAppByNameOrPath for: "${target}"`);

        // Check if target is a file on the Linux host (e.g. downloaded .exe or .msi)
        let resolvedHostPath = cleanTarget;
        if (resolvedHostPath.startsWith("~/")) {
            resolvedHostPath = path.join(os.homedir(), resolvedHostPath.slice(2));
        }

        const lowerTarget = resolvedHostPath.toLowerCase();
        const isFileTarget =
            resolvedHostPath.startsWith("/") ||
            resolvedHostPath.startsWith("./") ||
            lowerTarget.endsWith(".exe") ||
            lowerTarget.endsWith(".msi") ||
            lowerTarget.endsWith(".bat") ||
            lowerTarget.endsWith(".cmd") ||
            fs.existsSync(resolvedHostPath);

        let foundApp: WinApp | undefined;

        if (isFileTarget && (fs.existsSync(resolvedHostPath) || resolvedHostPath.startsWith("/"))) {
            const absPath = path.resolve(resolvedHostPath);
            const userHome = os.homedir();
            let windowsPath = "";

            if (absPath.startsWith(userHome)) {
                // In Windows, Z: is mapped directly to /shared (which is $HOME /home/jaime)
                const rel = path.relative(userHome, absPath);
                windowsPath = `Z:\\${rel.replace(/\//g, "\\")}`;
            } else {
                // Outside home, copy to storage/temp
                const tempDir = path.join(WINBOAT_DIR, "storage", "temp");
                if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
                const destFile = path.join(tempDir, path.basename(absPath));
                try {
                    fs.copyFileSync(absPath, destFile);
                    windowsPath = `C:\\storage\\temp\\${path.basename(absPath)}`;
                } catch (_) {
                    windowsPath = `Z:\\${path.basename(absPath)}`;
                }
            }

            const ext = path.extname(absPath).toLowerCase();
            const fileName = path.basename(absPath);

            if (ext === ".msi") {
                foundApp = {
                    Name: fileName,
                    Path: "msiexec.exe",
                    Args: `/i "${windowsPath}"`,
                    Source: "guest",
                    Usage: 0,
                };
            } else if (ext === ".bat" || ext === ".cmd") {
                foundApp = {
                    Name: fileName,
                    Path: "cmd.exe",
                    Args: `/c "${windowsPath}"`,
                    Source: "guest",
                    Usage: 0,
                };
            } else {
                foundApp = {
                    Name: fileName,
                    Path: windowsPath,
                    Args: "",
                    Source: "guest",
                    Usage: 0,
                };
            }

            logger.info(`Resolved host file to Windows path: ${absPath} -> ${windowsPath}`);
        } else {
            const apps = (await this.appMgr?.getApps()) || [];
            const targetSlug = slugify(cleanTarget.toLowerCase());

            foundApp = apps.find(a => {
                const name = a.Name.toLowerCase();
                const cleanName = name.replace(/^[⚙️🖥️]\s*/, "");
                const filePath = a.Path.toLowerCase();
                const normalizedPath = filePath.replace(/\\/g, "/");
                const baseName = path.basename(normalizedPath);
                const nameWithoutExt = path.basename(normalizedPath, path.extname(normalizedPath));

                return (
                    name === cleanTarget.toLowerCase() ||
                    cleanName === cleanTarget.toLowerCase() ||
                    slugify(cleanName) === targetSlug ||
                    slugify(name) === targetSlug ||
                    filePath === cleanTarget.toLowerCase() ||
                    normalizedPath === cleanTarget.toLowerCase() ||
                    baseName === cleanTarget.toLowerCase() ||
                    nameWithoutExt === cleanTarget.toLowerCase()
                );
            });
        }

        if (!foundApp) {
            foundApp = {
                Name: path.basename(target, path.extname(target)) || target,
                Path: target,
                Args: "",
                Source: "guest",
                Usage: 0,
            };
        }

        const displayName = foundApp.Name.replace(/^[⚙️🖥️]\s*/, "");
        logger.info(`Found app for launch: ${foundApp.Name} (${foundApp.Path})`);

        try {
            ipcRenderer?.send("show-launch-splash", displayName);
            const isInstaller = isFileTarget || foundApp.Path.endsWith(".msi") || foundApp.Path.startsWith("Z:");
            const actionText = isInstaller ? `Ejecutando instalador ${displayName}...` : `Abriendo ${displayName}...`;
            exec(`notify-send -i pulsar-windows "Pulsar Windows" "${actionText}" -a "Pulsar Windows"`, () => {});
        } catch (_) {}

        if (this.isOnline.value) {
            await this.launchApp(foundApp);
        } else {
            logger.info(`Pulsar Windows is offline. Starting VM to launch ${foundApp.Name}...`);
            try {
                exec(`notify-send -i pulsar-windows "Pulsar Windows" "Iniciando Windows en segundo plano para abrir ${displayName}..." -a "Pulsar Windows"`, () => {});
            } catch (_) {}

            if (this.containerStatus.value !== ContainerStatus.RUNNING) {
                await this.startContainer();
            }

            // Queue launch once online
            const stopWatch = watch(this.isOnline, async online => {
                if (online) {
                    stopWatch();
                    logger.info(`Online detected! Launching queued app: ${foundApp!.Name}`);
                    await this.launchApp(foundApp!);
                }
            });
        }
    }

    async launchApp(app: WinApp) {
        if (!this.isOnline.value) throw new Error("Cannot launch app, Winboat is offline");

        if (customAppCallbacks[app.Path]) {
            logger.info(`Found custom app command for '${app.Name}'`);
            customAppCallbacks[app.Path]!(this);
            this.appMgr?.incrementAppUsage(app);
            this.appMgr?.writeToDisk();
            return;
        }

        const cleanAppName = app.Name.replaceAll(/[,.'"]/g, "");
        const { username, password } = this.getCredentials();

        logger.info(`Launching app: ${app.Name} at path ${app.Path}`);

        const freeRDPInstallation = await getFreeRDP();

        // Arguments specified by user to override stock arguments
        const replacementArgs = this.#wbConfig?.config.rdpArgs.filter(a => a.isReplacement);
        // Additional (new) arguments added by user
        const newArgs = this.#wbConfig?.config.rdpArgs.filter(a => !a.isReplacement).map(v => v.newArg) ?? [];
        // The stock arguments after any replacements have been made and new arguments have been added
        const combinedArgs = stockArgs
            .map(argStr =>
                useOriginalIfUndefinedOrNull(replacementArgs?.find(r => argStr === r.original?.trim())?.newArg, argStr),
            )
            .concat(newArgs);
        let args = [`/u:${username}`, `/p:${password}`, `/v:127.0.0.1`, `/port:${HOST_RDP_PORT}`, ...combinedArgs];

        let dpr = 1;
        let hasMultipleDisplays = false;
        // `electron.screen` is documented as main-process only, so `require("electron").screen` may be undefined here;
        // then the old detection never saw the second monitor and the RemoteApp session stayed limited to the
        // primary monitor (windows could not be dragged to the other screen). Ask @electron/remote first and
        // fall back to Chromium's own multi-screen flag.
        try {
            const displays: any[] = require("@electron/remote").screen?.getAllDisplays?.() ?? [];
            if (displays.length > 0) {
                hasMultipleDisplays = displays.length > 1;
                dpr = Math.max(...displays.map(d => d.scaleFactor || 1));
            }
        } catch (_) {}
        if (!hasMultipleDisplays && typeof window !== "undefined") {
            hasMultipleDisplays = (window.screen as any)?.isExtended === true;
        }
        if (dpr === 1 && typeof window !== "undefined" && window.devicePixelRatio) {
            dpr = window.devicePixelRatio;
        }

        const autoScaleDesktop = Math.round(dpr * 100);
        const autoScale = dpr >= 1.75 ? 180 : dpr >= 1.25 ? 140 : 100;

        const effectiveScale = (this.#wbConfig?.config.scale && this.#wbConfig.config.scale !== 100)
            ? this.#wbConfig.config.scale
            : autoScale;

        const effectiveScaleDesktop = (this.#wbConfig?.config.scaleDesktop && this.#wbConfig.config.scaleDesktop !== 100)
            ? this.#wbConfig.config.scaleDesktop
            : autoScaleDesktop;

        const multiMonFlag = this.#wbConfig?.config.multiMonitor === MultiMonitorMode.Span
            ? "+span"
            : (this.#wbConfig?.config.multiMonitor === MultiMonitorMode.MultiMon || hasMultipleDisplays)
                ? "/multimon"
                : "";

        if (app.Path == InternalApps.WINDOWS_DESKTOP) {
            args = args.concat([
                "+f",
                this.#wbConfig?.config.smartcardEnabled ? "/smartcard" : "",
                `/scale:${effectiveScale}`,
                `/scale-desktop:${effectiveScaleDesktop}`,
            ]);
        } else {
            args = args.filter(a => a !== "/floatbar");
            // FreeRDP 3.33 rejects a double-quoted `cmd:"..."` value ("Invalid quoted argument") and the app then
            // fails to start, so the value goes unquoted (spaces are fine); quotes are only a last resort for commas.
            const appCmd =
                app.Args && app.Args.trim() !== ""
                    ? app.Args.includes(",")
                        ? `,cmd:"${app.Args}"`
                        : `,cmd:${app.Args}`
                    : "";
            args = args.concat([
                "-wallpaper",
                "+window-drag",
                ...macLikeKeyRemapArgs(),
                "-grab-keyboard",
                "-grab-mouse",
                "/mouse:grab:off",
                "+async-update",
                "+async-channels",
                multiMonFlag,
                `/scale:${effectiveScale}`,
                `/scale-desktop:${effectiveScaleDesktop}`,
                `/app:program:${app.Path},name:${cleanAppName}${appCmd}`,
            ]);
        }

        args = Array.from(new Set(args.filter(v => v.trim() !== "")));

        this.appMgr?.incrementAppUsage(app);
        this.appMgr?.writeToDisk();

        // Opt-in RemoteApp diagnostics: `touch ~/.local/share/pulsar-windows/rdp-debug` (or PULSAR_WINDOWS_RDP_DEBUG=1)
        // logs RAIL/window events of xfreerdp to rdp-debug.log, to report windows that become unresponsive.
        const rdpDebug = process.env.PULSAR_WINDOWS_RDP_DEBUG === "1" || fs.existsSync(path.join(WINBOAT_DIR, "rdp-debug"));
        if (rdpDebug) {
            args = args.concat([
                "/log-level:INFO",
                "/log-filters:com.freerdp.channels.rail.client:DEBUG,com.freerdp.core.rail:DEBUG,com.freerdp.core.window:DEBUG,com.freerdp.client.x11:DEBUG",
            ]);
        }

        // Terminate any existing FreeRDP client before starting the new one. A client left behind (xfreerdp can ignore
        // SIGTERM while a RemoteApp session is closing) keeps its stale RemoteApp windows mapped on top of the new ones,
        // swallowing the input: the new window looks disabled with "something invisible" over it. So: SIGTERM, wait
        // (without blocking the renderer) until they are gone, and SIGKILL whatever is still alive.
        try {
            await terminateStaleFreeRDP();
        } catch (_) {}

        if (freeRDPInstallation) {
            try {
                await ensureGuestSessionHygiene(freeRDPInstallation, [`/u:${username}`, `/p:${password}`, `/v:127.0.0.1`, `/port:${HOST_RDP_PORT}`]);
                await terminateStaleFreeRDP();
            } catch (e) {
                logger.warn("Guest session hygiene failed:", e);
            }
        }

        if (!freeRDPInstallation) {
            logger.error("No FreeRDP installation found");
            try {
                ipcRenderer?.send("hide-launch-splash");
            } catch (_) {}
            return;
        }

        try {
            const safeToLogArgs = freeRDPInstallation.stringifyExec(args).replace(/\/p:[^ ]+/g, "/p:********");
            logger.info(`Launch FreeRDP with command:\n${safeToLogArgs}`);
            setTimeout(() => {
                try {
                    ipcRenderer?.send("hide-launch-splash");
                } catch (_) {}
            }, 2500);
            const rdpRes = await freeRDPInstallation.exec(args);
            if (rdpDebug) writeRdpDebugLog(rdpRes.stdout, rdpRes.stderr);
        } catch (e) {
            if (rdpDebug) writeRdpDebugLog((e as any)?.stdout ?? "", (e as any)?.stderr ?? "");
            const execError = e as ExecFileAsyncError;
            const ERRINFO_RPC_INITIATED_DISCONNECT = 0x00000001;
            const ERRINFO_LOGOFF_BY_USER = 0x0000000c;

            // TODO: Handle all FreeRDP error codes
            // https://github.com/FreeRDP/FreeRDP/blob/3fc1c3ce31b5af1098d15603d7b3fe1c93cf77a5/include/freerdp/error.h#L58
            switch (execError.code) {
                case ERRINFO_RPC_INITIATED_DISCONNECT: {
                    logger.info("FreeRDP connection already established.");
                    logger.info("Creating new session..");
                    break;
                }
                case ERRINFO_LOGOFF_BY_USER: {
                    logger.info("FreeRDP disconnected due to user logging off.");
                    break;
                }
                default: {
                    logger.warn(`FreeRDP process returned error code '${execError.code}'`);
                }
            }
        }
    }

    async checkVersionAndUpdateGuestServer() {
        try {
            const versionRes = await nodeFetch(`${WINBOAT_API_URL}/version`, { headers: guestAuthHeaders() });
            const version = (await versionRes.json()) as GuestServerVersion;
            logger.info(`Guest Server is running version: ${version.version}`);
        } catch (e) {
            logger.warn("Could not check guest server version:", e);
        } finally {
            this.isUpdatingGuestServer.value = false;
        }
    }

    /**
     * Whether or not the Winboat singleton has a QMP interval active
     */
    get hasQMPInterval() {
        return this.#qmpInterval !== null;
    }
}
