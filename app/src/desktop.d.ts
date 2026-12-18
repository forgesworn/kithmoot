import type { LinuxAppAudioBridge } from './linux-app-audio.js'
import type { WaylandWindowBridge } from './wayland-window-capture.js'
import type { AreaCheck, AreaRect } from './share-area.js'
import type { RedactionState } from './redaction-geometry.js'

export {}
declare global {
  interface Window {
    kithmootDesktop?: {
      onSpryPairing?(listener: (hash: string) => void): void
      /** 'inset' when the main process hid the title bar (macOS). Absent before desktop 0.1.96. */
      titleBar?: 'inset' | null
      /** Full-screen changes of the main window, sent only with an inset title bar. Absent before desktop 0.1.96. */
      onWindowState?(listener: (state: { fullScreen: boolean }) => void): () => void
      supportsShareArea?: boolean
      waylandWindow?: WaylandWindowBridge
      shareAreaMode?: 'frame' | 'preview' | null
      armShareArea(): Promise<boolean>
      shareAreaState(): Promise<AreaRect | null>
      /** Whether the frame sits wholly on one screen, and why the last request to share was refused. */
      shareAreaCheck?(): Promise<AreaCheck | null>
      onShareAreaCheck?(listener: (check: AreaCheck | null) => void): () => void
      /** macOS's Screen Recording status for the app; 'granted' elsewhere. */
      windowOnlyCapture?(excluded: readonly string[] | null): Promise<true | string | null>
      screenAccess?(): Promise<string>
      openDeviceSettings?(kind: 'camera' | 'microphone' | 'sound'): Promise<boolean>
      platform?: string
      /** The shell's Electron version, for diagnostics; the User-Agent no longer carries it. Absent before the reduced User-Agent. */
      electronVersion?: string | null
      nearbyBluetooth?: {
        arm(id: string): Promise<boolean>
        choose(id: string, deviceId: string): Promise<boolean>
        subscribe(id: string, receive: (devices: ReadonlyArray<{ id: string; name: string }>) => void): () => void
      }
      linuxAppAudio?: LinuxAppAudioBridge
      /** The capture id (`window:<id>:0`) of every window of this app. */
      ownCaptureIds?(): Promise<string[]>
      shareAreaAction(action: string, value?: unknown): void
      onShareAreaState(listener: (state: AreaRect | null) => void): () => void
      marksAction?(action: 'draw', value: boolean): void
      onMarksDrawing?(listener: (drawing: boolean) => void): () => void
      supportsCompositorMarks?: boolean
      compositorMarksBegin?(lease: string, kind: 'window' | 'screen'): Promise<boolean>
      compositorMarksPaint?(lease: string, strokes: { points: { x: number; y: number }[]; color: string; alpha: number }[]): void
      compositorMarksEnd?(lease: string): void
      onCompositorMark?(listener: (lease: string, command: { op: 'stroke' | 'clear' | 'stop'; points?: { x: number; y: number }[] }) => void): () => void
      supportsRedaction?: boolean
      redactionBegin?(): Promise<RedactionState | null>
      redactionState?(): Promise<RedactionState | null>
      redactionAction?(id: string | null, action: string, value?: unknown): void
      onRedactionState?(listener: (state: RedactionState | null) => void): () => void
      setCallActive(active: boolean): void
      updateState(): Promise<{ phase: 'disabled' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'; version?: string; message?: string; unverified?: boolean; interrupted?: boolean; otherCopy?: boolean }>
      installUpdate(): Promise<boolean>
      /** What the signed manifest says about applying the staged update; undefined on the Mac or when it cannot be read. Absent before the automatic updates. */
      updatePolicy?(): Promise<{ applyWhenIdle: boolean; publishedMs: number | null } | undefined>
      /** Asks the main process to apply the staged update now: it decides again from the window, the relay and the signed manifest. */
      installUpdateAutomatically?(): Promise<boolean>
      /** Whether the main process would apply the staged update now: 'later' (the window is behind another, the relay is in use) or 'never' for this release. */
      updatePreflight?(): Promise<'ok' | 'later' | 'never'>
      onUpdateState(listener: (state: { phase: string; version?: string; message?: string; unverified?: boolean; interrupted?: boolean; otherCopy?: boolean }) => void): () => void
      setUnread(count: number): void
      notify(content: { title: string; body: string; tag: string; roomId: string; silent: boolean }): void
      /** Close every banner this window put up for one room. Absent before desktop 0.1.58. */
      clearRoomNotices?(roomId: string): void
      /** Close one banner by its tag. */
      clearNotice?(tag: string): void
      onOpenRoom(listener: (roomId: string) => void): () => void
      /** What the room on screen allows, for the Room menu. Absent before desktop 0.1.92. */
      setRoomMenuState?(state: Record<string, unknown>): void
      /** A chosen application menu item, by its name. Absent before desktop 0.1.92. */
      onMenuCommand?(listener: (command: string) => void): () => void
      /** The account on screen, its relays and whether it has a hand-claimed
       *  Spry pairing, for the built-in call relay. Absent before K4. */
      setRelayContext?(context: { participant?: string; relays: string[]; handPaired: boolean }): void
      /** The built-in call relay's state and, while it runs, this computer's own pairing. */
      relayState?(): Promise<{ state: Record<string, unknown>; pairing: unknown } | null>
      onRelayState?(listener: (value: { state: Record<string, unknown>; pairing: unknown } | null) => void): () => void
      /** The relay page's Turn on (after its own consent dialog), Stop, Start it when KithMoot opens and Remove keys. Absent before K5. */
      relayStart?(): Promise<boolean>
      relayStop?(): Promise<boolean>
      relaySetStartOnOpen?(on: boolean): Promise<boolean>
      relayRemoveKeys?(): Promise<boolean>
      /** Open verified media in a separate, non-persistent native renderer. */
      beginAttachment?(metadata: { name: string; type: string; kind: 'image' | 'audio' | 'video'; size: number }): Promise<string | null>
      writeAttachment?(id: string, chunk: Uint8Array | ArrayBuffer, finish: boolean): Promise<boolean>
      closeAttachment?(id: string): Promise<void>
      closeAttachments?(): Promise<void>
    }
  }
}
