/**
 * tgcalls-js — pytgcalls-style Telegram group call wrapper for Node.js.
 *
 * Built on the official `ntgcalls` native binding (C++ WebRTC core by the
 * pytgcalls team) and any supported MTProto client (GramJS / teleproto / mtcute).
 *
 * Join flow:
 *   1. channels.getFullChannel(chat)          → full_chat.call (InputGroupCall)
 *   2. ntgcalls.createCall(chatId)            → native join params (JSON w/ ssrc)
 *   3. ntgcalls.setStreamSources(...)         → ffmpeg/yt-dlp PCM source
 *   4. phone.joinGroupCall(params=DataJSON)   → updates contain
 *      UpdateGroupCallConnection with native connect params
 *   5. ntgcalls.connect(chatId, connParams)   → media starts flowing
 */

import {
  Format,
  NTgCalls,
  ConnectionState,
  ConnectionMode,
  LogLevel,
  MediaSource,
  StreamMode,
  StreamType,
  StreamDevice,
  StreamStatus,
  setLogLevel,
} from 'ntgcalls';
import type { MediaDescription } from 'ntgcalls';
import type {
  ActiveCall,
  AudioFilterPreset,
  AudioSource,
  ChatRef,
  DeviceInfo,
  EditParticipantOptions,
  JoinOptions,
  JoinResult,
  LoopMode,
  MTProtoAdapter,
  MediaDevices,
  MediaState,
  NativeRecordingOptions,
  PlaybackControls,
  PlaybackFilterOptions,
  RecordOptions,
  RecordingInfo,
  FolderRecordingTarget,
  RecordingStoppedInfo,
  RemoteSourceInfo,
  StreamEndInfo,
  TgCallsOptions,
  VideoOptions,
} from './types.js';
import { createAdapter, extractSsrc, sleep } from './adapters/index.js';
import { AlreadyInCallError, ClientDisposedError, NoVoiceChatError, TgCallsError } from './errors.js';
import {
  audioDescription,
  playbackAudioDescription,
  deviceVideoDescription,
  videoDescription,
  nativeRecordingDescription,
  recordingDescription,
  playbackRate,
  requireMediaExecutable,
  resolveAudioFilterExpression,
  resolveDeviceMetadata,
  resolveYouTube,
  resolveYouTubeStreams,
  probeVideo,
} from './media.js';
import { P2PCallManager, type ListenCallsOptions, type OutgoingCallOptions } from './calls.js';
import { getCallDenialReason as checkCall, type CallCheckOptions, type CallDenialReason } from './eligibility.js';
import { NativeEventRouter, connectionStateName, isTerminalConnectionState } from './native-events.js';
import { FolderRecorder } from './folder-recording.js';
import { BroadcastController, type BroadcastAdapterPort } from './broadcast.js';
import {
  ConferenceController,
  type ConferenceAdapter,
  type ConferenceHandle,
  type ConferenceMessageEvent,
  type ConferenceParticipantsEvent,
  type ConferenceMessageInput,
  type ConferenceMessageReceipt,
  type ConferenceRemovalReceipt,
  type ConferenceRef,
  type ConferenceOptions,
  type NativeConferencePort,
} from './conference.js';
import { RtmpPublisher, type RtmpPublisherOptions } from './rtmp.js';
import { GroupParticipantController } from './group-participants.js';
import { type ParticipantInfo } from './participants.js';
import { asBigInt0 } from './adapters/utils.js';
import { StateStore, ResumeController, type SavedGroup, type ResumeOptions, type ResumeReport, type PersistenceError } from './persistence.js';
import {
  PacedAudioQueue,
  normalizeIncomingAudioFrames,
  normalizeIncomingVideoFrames,
  pushExternalAudioFrame,
  pushExternalVideoFrame,
  type ExternalAudioFrame,
  type ExternalAudioSinkOptions,
  type ExternalVideoFrame,
  type ExternalVideoSinkOptions,
  type InterruptAudioResult,
  type PushAudioOptions,
  type PushVideoOptions,
  type VoiceActivityEvent,
  type VoiceActivityOptions,
} from './external-frames.js';
import { GeminiLiveSession, type GeminiLiveOptions } from './gemini-live.js';

export interface TgCallsEvents {
  /** Fired when the native audio stream ends (e.g. file finished). */
  streamEnd: (info: StreamEndInfo) => void | Promise<void>;
  /** Fired on native connection state changes. */
  connectionChange: (chatId: bigint, state: ConnectionState) => void | Promise<void>;
  /** Raw TL updates related to group calls (pass-through). */
  update: (update: unknown) => void | Promise<void>;
  recordingStopped: (chatId: bigint, info: RecordingStoppedInfo) => void | Promise<void>;
  recordingError: (chatId: bigint, error: Error) => void | Promise<void>;
  broadcastError: (chatId: bigint, error: Error) => void | Promise<void>;
  conferenceMessage: (event: ConferenceMessageEvent) => void | Promise<void>;
  /** Asynchronous conference failure; `ConferenceE2eFailureError` when native E2E encryption failed. */
  conferenceError: (error: unknown) => void | Promise<void>;
  /** The members of a conference's native E2E chain changed (ntgcalls 4.x). */
  conferenceParticipants: (event: ConferenceParticipantsEvent) => void | Promise<void>;
  persistenceError: (error: PersistenceError) => void | Promise<void>;
  /** A remote participant's stream (camera / microphone / screen) changed state. */
  remoteSourceChange: (chatId: bigint, source: RemoteSourceInfo) => void | Promise<void>;
}

interface ViewerSession {
  nativeId: bigint; call: unknown; dcId: number; source: number;
  mode: 'RTC' | 'STREAM' | 'RTMP'; controller?: BroadcastController;
  options: { requireStream?: boolean };
}

/** A track may repeat at most this often, so one that ends at once cannot restart in a tight loop. */
const MIN_REPEAT_INTERVAL_MS = 1000;

export class TgCallsClient {
  /** Direct access to the underlying native instance (advanced use). */
  readonly ntg: NTgCalls;
  private readonly nativeEvents: NativeEventRouter;

  /** Run a user event handler without letting a throw/reject crash the process. */
  private fireAndForget(fn: () => unknown): void {
    try {
      Promise.resolve(fn()).catch((err: unknown) => {
        this.opts.logger?.error('[tgcalls-js] event handler error:', err);
      });
    } catch (err) {
      this.opts.logger?.error('[tgcalls-js] event handler error:', err);
    }
  }

  private readonly adapter: MTProtoAdapter;
  private readonly opts: TgCallsOptions;
  private readonly calls = new Map<bigint, ActiveCall>();
  /** Previously resolved usernames/links, used by synchronous introspection. */
  private readonly chatAliases = new Map<string, bigint>();
  /** Chats with a join operation in progress; prevents duplicate parallel joins. */
  private readonly joining = new Set<bigint>();
  private readonly eventHandlers: { [K in keyof TgCallsEvents]?: Array<TgCallsEvents[K]> } = {};
  private updateUninstall: (() => void) | null = null;
  private pendingConnectionParams: string | null = null;
  /** Connection updates have no reliable chat correlation, so consume them serially. */
  private connectionParamsQueue: Promise<void> = Promise.resolve();
  private nativeWired = false;
  /**
   * Per-chat video channel (camera OR screen) with the caller's requested
   * VideoOptions, so setSource() can rebuild it. ntgcalls' setStreamSources
   * REPLACES all devices: any device left out of the description is removed.
   */
  private readonly videoState = new Map<bigint, { device: 'camera' | 'screen'; target: VideoOptions }>();
  /** Per-chat native stream types that already ended (audio/video aware streamEnd). */
  private readonly ended = new Map<bigint, Set<StreamType>>();
  /** In-flight leave operations, including cleanup after native disconnection. */
  private readonly pendingLeave = new Map<bigint, Promise<void>>();
  /**
   * Per-chat playlist: queued tracks played in order on streamEnd, plus an
   * optional hold track looped while the queue is empty. The currently playing
   * track is ActiveCall.source (no separate field needed).
   */
  private readonly playlists = new Map<bigint, { queue: AudioSource[]; hold: AudioSource | null }>();
  private readonly playbackControls = new Map<bigint, PlaybackControls>();
  private readonly sourceSwitches = new Map<bigint, Promise<unknown>>();
  /** Where the current source started. `ntg.time()` restarts at 0 with every new source. */
  private readonly playing = new Map<bigint, { startSec: number; rate: number; startedAt: number }>();
  /** Tracks paused by skip() with nothing queued; resume() continues them. */
  private readonly skipped = new Map<bigint, AudioSource>();
  /** Per-chat order of play/enqueue/playNext/skip, so a second call sees the join of the first. */
  private readonly playlistOperations = new Map<bigint, Promise<unknown>>();
  private readonly pacedAudioQueues = new Map<bigint, PacedAudioQueue>();
  private readonly idleTimers = new Map<bigint, ReturnType<typeof setTimeout>>();
  /** Per-chat active recording (incoming audio mixed by ntgcalls → ffmpeg). */
  private readonly recordings = new Map<bigint, RecordingInfo>();
  private static nextFeatureId = -8_000_000_000_000_000_000n;
  private readonly viewers = new Map<bigint, ViewerSession>();
  private readonly featureNativeIds = new Set<bigint>();
  private readonly publishers = new Map<bigint, RtmpPublisher>();
  /** Per-chat serialization of RTMP publisher replacement/close operations. */
  private publisherOps?: Map<bigint, Promise<unknown>>;
  private conferenceController?: ConferenceController;
  /** EXTERNAL sinks requested per conference; reapplied when recovery replaces the native session. */
  private readonly conferencePlayback = new WeakMap<ConferenceHandle, MediaDescription>();
  /** EXTERNAL sinks requested per group call; reapplied when a recording releases PLAYBACK. */
  private readonly groupPlayback = new Map<bigint, MediaDescription>();
  private readonly folderRecorders = new Map<bigint, FolderRecorder>();
  private readonly recordingOperations = new Map<bigint, Promise<unknown>>();
  private readonly groupParticipants = new Map<bigint, GroupParticipantController>();
  /** Active incoming-P2P-call listener, if any. */
  private callManager: P2PCallManager | null = null;
  private readonly stateStore?: StateStore;
  private readonly restoreController?: ResumeController;
  private readonly desiredGroups = new Map<string, SavedGroup>();
  private readonly pausedGroups = new Set<bigint>();
  /** Calls muted by joinIdle() itself, not by the caller: the first real source unmutes them. */
  private readonly idleMuted = new Set<bigint>();
  private readonly groupJoinOptions = new Map<bigint, JoinOptions>();
  private readonly recordingSegments = new Map<bigint, number>();
  /** Original recording target per chat, so resumes never grow the filename. */
  private recordingBaseTargets?: Map<bigint, string | { dir: string; video?: boolean }>;
  private stateInitialization?: Promise<void>;
  private stateWrites: Promise<void> = Promise.resolve();
  private persistenceSuspended = 0;
  /** Set by dispose(): in-flight joins must roll back instead of registering a call. */
  private disposed = false;
  /** Native connection state that failed while a join was still in flight. */
  private readonly joinConnectFailed = new Map<bigint, ConnectionState>();

  constructor(opts: TgCallsOptions) {
    this.opts = { logger: { error: console.error.bind(console) }, ...opts };
    this.adapter = createAdapter(opts.client, { Api: opts.Api });
    this.ntg = new NTgCalls();
    this.nativeEvents = new NativeEventRouter(this.ntg, (error) => {
      this.opts.logger?.error('[tgcalls-js] native event consumer failed:', error);
    });
    if (opts.statePath) {
      this.stateStore = new StateStore(opts.statePath, {
        ...opts.persistence, onError: (error) => this.emit('persistenceError', error),
      });
      this.restoreController = new ResumeController(this.stateStore, {
        isActive: (id) => this.calls.has(id) || this.joining.has(id),
        joinGroup: async (id, source, flags) => {
          const join: JoinOptions = {
            allowCreate: false, muted: true, paused: true, autoLeave: false,
            inviteHash: flags.inviteHash,
            ...(flags.video ? { video: flags.video.options, presentation: flags.video.device === 'screen' } : {}),
          };
          if (source) {return this.join(id, source, join);}
          return this.joinIdle(id, join);
        },
        joinViewer: (id) => this.joinStreamMode(id),
        restorePlaylist: async (id, playlist) => {this.playlists.set(id, { queue: [...playlist.queue], hold: playlist.hold });},
        setPaused: async (id, paused) => {if (paused) {await this.pause(id);} else {await this.resume(id);}},
        setMuted: async (id, muted) => {if (muted) {await this.mute(id);} else {await this.unmute(id);}},
        setAutoLeave: async (id, autoLeave) => {const call = this.calls.get(id); if (!call) {throw new Error('Restored group is no longer active');} call.autoLeave = autoLeave;},
        startRecording: async (id, target, recordOptions) => {
          await this.startRecording(id, target);
          this.recordingSegments.set(id, recordOptions.segment);
          // Keep the FIRST target as the base: later resumes must not grow the name.
          if (!this.recordingBaseTargets?.has(id)) (this.recordingBaseTargets ??= new Map()).set(id, recordOptions.previousTarget);
        },
        rollback: (id) => this.leave(id),
      }, opts.restore);
    }
  }

  /**
   * Register an event handler. Multiple handlers per event are supported and all
   * run (in registration order). Returns an unsubscribe function. Registering any
   * `streamEnd` handler suppresses auto-leave.
   */
  on<K extends keyof TgCallsEvents>(event: K, handler: TgCallsEvents[K]): () => void {
    const list = (this.eventHandlers[event] ??= []) as Array<TgCallsEvents[K]>;
    list.push(handler);
    if (event !== 'update') {
      this.wireNative();
    }
    return () => this.off(event, handler);
  }

  /** Remove a previously registered handler (no-op if not registered). */
  off<K extends keyof TgCallsEvents>(event: K, handler: TgCallsEvents[K]): void {
    const list = this.eventHandlers[event] as Array<TgCallsEvents[K]> | undefined;
    if (!list) {return;}
    const i = list.indexOf(handler);
    if (i >= 0) {list.splice(i, 1);}
  }

  /** Register a handler that runs once, then removes itself. Returns unsubscribe. */
  once<K extends keyof TgCallsEvents>(event: K, handler: TgCallsEvents[K]): () => void {
    const wrap = ((...args: Parameters<TgCallsEvents[K]>) => {
      this.off(event, wrap as TgCallsEvents[K]);
      return (handler as (...a: any[]) => unknown)(...args);
    }) as TgCallsEvents[K];
    return this.on(event, wrap);
  }

  /** Run every registered handler for an event; a throwing handler never crashes. */
  private emit<K extends keyof TgCallsEvents>(event: K, ...args: Parameters<TgCallsEvents[K]>): void {
    const list = this.eventHandlers[event];
    if (!list || list.length === 0) {return;}
    for (const h of [...list]) {
      this.fireAndForget(() => (h as (...a: any[]) => unknown)(...args));
    }
  }

  /** Marked chat ids of all active calls. */
  activeCalls(): bigint[] {
    return [...this.calls.keys()];
  }

  /** Info about one active call, or null. Resolve a username first for this sync lookup. */
  getCall(chatId: ChatRef): ActiveCall | null {
    const id = this.cachedChatId(chatId);
    return id === undefined ? null : (this.calls.get(id) ?? null);
  }

  /** True when streaming audio into this chat right now; resolve aliases first. */
  isActive(chatId: ChatRef): boolean {
    const id = this.cachedChatId(chatId);
    return id !== undefined && this.calls.has(id);
  }

  /** Wait for the latest desired group snapshot to reach the state file. */
  async flushState(): Promise<void> {
    if (!this.stateStore) {return;}
    await this.initializeState();
    for (const id of this.calls.keys()) {await this.persistGroup(id);}
    await this.stateWrites;
  }

  /** Explicitly rejoin saved groups; P2P/conference keys and native sockets are never restored. */
  async resumeFromState(options: ResumeOptions = {}): Promise<ResumeReport> {
    if (!this.restoreController) {throw new Error('resumeFromState requires statePath');}
    await this.initializeState();
    this.persistenceSuspended++;
    let report: ResumeReport;
    try {report = await this.restoreController.resume(options);}
    finally {this.persistenceSuspended--;}
    for (const id of report.restored) {await this.persistGroup(id);}
    return report;
  }

  private initializeState(): Promise<void> {
    if (!this.stateStore) {return Promise.resolve();}
    return this.stateInitialization ??= this.stateStore.load().then((saved) => {
      for (const group of saved.groups) {this.desiredGroups.set(group.chatId, group);}
    });
  }

  private persistGroup(id: bigint, remove = false): Promise<void> {
    if (!this.stateStore || this.persistenceSuspended) {return Promise.resolve();}
    const update = this.stateWrites.then(async () => {
      await this.initializeState();
      const active = this.calls.get(id);
      if (remove) {this.desiredGroups.delete(String(id));}
      else if (active) {
        const video = this.videoState.get(id);
        const queue = this.playlists.get(id);
        const recording = this.recordings.get(id);
        const join = this.groupJoinOptions.get(id);
        this.desiredGroups.set(String(id), {
          kind: this.viewers.has(id) ? 'group-viewer' : 'group-rtc', chatId: String(id),
          source: this.isIdleSource(active.source) ? null : { ...active.source },
          join: { muted: active.muted && !this.idleMuted.has(id), autoLeave: active.autoLeave, ...(join?.inviteHash ? { inviteHash: join.inviteHash } : {}) },
          paused: this.pausedGroups.has(id),
          playlist: { queue: (queue?.queue ?? []).map((source) => ({ ...source })), hold: queue?.hold ? { ...queue.hold } : null },
          ...(video ? { video: { device: video.device, options: { ...video.target } } } : {}),
          ...(recording ? { recording: { target: recording.mode === 'folder'
            ? { dir: recording.path, video: recording.video } : recording.path, segment: this.recordingSegments.get(id) ?? 0,
            ...(this.recordingBaseTargets?.get(id) !== undefined ? { baseTarget: this.recordingBaseTargets.get(id) } : {}) } } : {}),
        });
      }
      await this.stateStore!.save([...this.desiredGroups.values()]);
    });
    this.stateWrites = update.catch(() => {}); // returned promise/event retains the original error
    return update;
  }

  // ------------------------------------------------------------------ join

  /**
   * Join the voice chat of `chat` and start streaming `source`.
   * Optionally share video from the same source via options.video.
   */
  async join(chat: ChatRef, source: AudioSource, options: JoinOptions = {}): Promise<JoinResult> {
    const chatId = await this.resolveChatId(chat);
    if (this.calls.has(chatId) || this.joining.has(chatId)) {
      throw new AlreadyInCallError(chatId);
    }
    this.joining.add(chatId);

    let inputCall: unknown;
    let joinParams: string | undefined;
    try {
      await this.initializeState();
      inputCall = await this.adapter.getGroupCall(chatId, options.allowCreate === true);

      // Native join params — created exactly once; the SAME params string must
      // be sent in JoinGroupCall and its ssrc later reused for LeaveGroupCall.
      joinParams = await this.ntg.createCall(chatId);
      return await this.joinInner(chatId, inputCall, joinParams, source, options);
    } catch (err) {
      // Don't leave a half-open native call or a zombie participant behind.
      this.joinConnectFailed.delete(chatId);
      this.calls.delete(chatId);
      this.videoState.delete(chatId);
      this.ended.delete(chatId);
      await this.ntg.stop(chatId).catch(() => { /* already stopped */ });
      if (inputCall !== undefined && joinParams !== undefined) {
        await this.adapter.leaveGroupCall(inputCall, extractSsrc(joinParams)).catch(() => {
          /* never joined / already gone */
        });
      }
      throw err;
    } finally {
      this.joining.delete(chatId);
    }
  }

  private async joinInner(
    chatId: bigint,
    inputCall: unknown,
    joinParams: string,
    source: AudioSource,
    options: JoinOptions,
  ): Promise<JoinResult> {
    // Media sources set before the MTProto join so media flows immediately.
    const controls = this.playbackControls.get(chatId);
    const playback = controls
      ? { volume: controls.volume, speed: controls.speed, filter: controls.filter }
      : undefined;
    const mic = source.kind === 'device' && source.microphone === false
      ? undefined
      : await playbackAudioDescription(source, this.opts, playback, Boolean(options.video) || options.presentation === true);
    const media: Record<string, unknown> = mic ? { microphone: mic } : {};
    const deviceCamera = options.presentation !== true
      && source.kind === 'device'
      && (source.camera !== undefined || (options.video !== false && options.video !== undefined));
    const cameraVideo = options.presentation !== true
      && options.video !== false
      && options.video !== undefined
      && source.kind !== 'shell'
      && source.kind !== 'external'
      && source.kind !== 'device';
    if (deviceCamera) {
      const targetOpts = typeof options.video === 'object' ? options.video : {};
      media.camera = deviceVideoDescription('camera', source.camera, targetOpts);
      this.videoState.set(chatId, { device: 'camera', target: targetOpts });
    } else if (cameraVideo) {
      const srcPath = source.kind === 'file' ? source.path : source.url;
      const targetOpts = typeof options.video === 'object' ? options.video : {};
      const probed = await probeVideo(srcPath, this.opts, targetOpts);
      media.camera = videoDescription(
        source as Exclude<AudioSource, { kind: 'shell' | 'external' | 'device' }>,
        { ...probed, ...targetOpts, width: probed.width, height: probed.height, fps: probed.fps },
        this.opts,
        playback,
      );
      this.videoState.set(chatId, { device: 'camera', target: targetOpts });
    }
    await this.ntg.setStreamSources(chatId, StreamMode.CAPTURE, media);
    if (options.muted) {await this.ntg.mute(chatId);}
    if (options.paused) {await this.ntg.pause(chatId); this.pausedGroups.add(chatId);}
    this.wireNative();

    const connParams = await this.joinGroupCall(inputCall, joinParams, {
      ...options,
      // videoStopped=false only when we actually share camera video.
      muted: options.muted === true,
      videoStopped: !(cameraVideo || deviceCamera),
    });
    await this.ntg.connect(chatId, connParams, false);
    // ntgcalls keeps sending audio when mute() was only called before connect().
    if (options.muted) {await this.ntg.mute(chatId);}
    // dispose() may have completed while this join was awaiting connect:
    // roll back instead of registering a call on a disposed client.
    if (this.disposed) {throw new ClientDisposedError();}
    const connectFailed = this.joinConnectFailed.get(chatId);
    if (connectFailed !== undefined) {
      this.joinConnectFailed.delete(chatId);
      const reason = `native connection ${connectionStateName(connectFailed)} during join`;
      throw new Error(reason);
    }

    let presentationActive = false;
    const wantDeviceScreen = source.kind === 'device' && (options.presentation === true || source.screen !== undefined);
    if (wantDeviceScreen || (options.presentation === true && source.kind !== 'shell' && source.kind !== 'external' && source.kind !== 'device')) {
      try {
        const targetOpts = typeof options.video === 'object' ? options.video : {};
        const presParamsPayload = await this.ntg.initPresentation(chatId);
        let screenDesc: unknown;
        if (source.kind === 'device') {
          screenDesc = deviceVideoDescription('screen', source.screen, targetOpts);
        } else {
          const srcPath = source.kind === 'file' ? source.path : source.url;
          const probed = await probeVideo(srcPath, this.opts, targetOpts);
          const videoOpts: VideoOptions = {
            ...probed,
            ...targetOpts,
            width: probed.width,
            height: probed.height,
            fps: probed.fps,
          };
          screenDesc = videoDescription(source as Exclude<AudioSource, { kind: 'shell' | 'external' | 'device' }>, videoOpts, this.opts);
        }
        // Camera and screen can't be mixed in ntgcalls: this call replaces the
        // camera with the screen channel (audio restarts together with it).
        const presMic = audioDescription(source, this.opts);
        await this.ntg.setStreamSources(chatId, StreamMode.CAPTURE, {
          ...(presMic ? { microphone: presMic } : {}),
          screen: screenDesc,
        } as never);
        this.ended.delete(chatId);
        const presConnParams = await this.joinPresentationCall(inputCall, presParamsPayload);
        await this.ntg.connect(chatId, presConnParams, true);
        presentationActive = true;
        this.videoState.set(chatId, { device: 'screen', target: targetOpts });
      } catch {
        /* Presentation fallback */
      }
    }

    const ssrc = extractSsrc(joinParams);
    this.calls.set(chatId, {
      chatId,
      call: inputCall,
      ssrc,
      source,
      videoActive: !presentationActive && (cameraVideo || deviceCamera),
      presentationActive,
      muted: options.muted === true,
      autoLeave: options.autoLeave !== false,
      joinedAt: Date.now(),
    });
    // A presentation restarts the audio without playback filters.
    this.playing.set(chatId, { startSec: 0, rate: presentationActive ? 1 : playbackRate(playback), startedAt: Date.now() });
    this.groupJoinOptions.set(chatId, { ...options });
    this.clearIdleTimer(chatId);
    this.wireNative();
    await this.persistGroup(chatId);
    return { chatId, call: inputCall, ssrc };
  }

  /** join() with a YouTube/any yt-dlp-supported page URL. */
  async joinYouTube(chat: ChatRef, url: string, options: JoinOptions = {}): Promise<JoinResult> {
    const isVideo = Boolean(options.video || options.presentation);
    if (isVideo) {
      // Separate video + audio streams: avoids the low-res pre-merged format.
      const vOpts = typeof options.video === 'object' ? options.video : {};
      const maxHeight = Math.min(vOpts.width ?? 1280, vOpts.height ?? 720);
      const streams = await resolveYouTubeStreams(url, this.opts, maxHeight);
      if (streams === null) {
        throw new Error(`yt-dlp failed to resolve: ${url}`);
      }
      return this.join(chat, {
        kind: 'url',
        url: streams.url,
        ...(streams.audioUrl !== undefined ? { audioUrl: streams.audioUrl } : {}),
      }, options);
    }
    const direct = await resolveYouTube(url, this.opts, false);
    if (direct === null) {
      throw new Error(`yt-dlp failed to resolve: ${url}`);
    }
    return this.join(chat, { kind: 'url', url: direct }, options);
  }

  /** Resolve a YouTube/any yt-dlp-supported page URL to a direct media URL. */
  async resolveYouTube(url: string, video = false): Promise<string | null> {
    return resolveYouTube(url, this.opts, video);
  }

  /**
   * Join a voice chat WITHOUT streaming audio (idle presence).
   *
   * On UDP-restricted hosts the regular RTC join gets ICE-timeout-kicked by
   * Telegram after ~25s. When creating a missing call with allowCreate, this
   * creates it in RTMP-stream mode and joins muted with no local sources. An
   * already-existing call is not converted, so its connection mode is unchanged.
   */
  async joinIdle(chat: ChatRef, options: JoinOptions = {}): Promise<JoinResult> {
    const chatId = await this.resolveChatId(chat);
    if (this.calls.has(chatId) || this.joining.has(chatId)) {
      throw new AlreadyInCallError(chatId);
    }
    this.joining.add(chatId);

    let inputCall: unknown;
    let joinParams: string | undefined;
    let joinAttempted = false;
    try {
      await this.initializeState();
      let missingCall = false;
      inputCall = await this.adapter.getGroupCall(chatId, false).catch(() => { missingCall = true; return null; });
      if (inputCall === null) {
        // Distinguish an empty response (no voice chat) from a transport failure.
        if (missingCall && options.allowCreate !== true) {
          throw new Error('Failed to fetch the group call (transport error)');
        }
        if (options.allowCreate !== true) {
          throw new NoVoiceChatError();
        }
        // RTMP mode keeps idle presence alive on hosts that cannot establish
        // an RTC media path. Existing calls cannot be converted to RTMP.
        inputCall = await this.adapter.getGroupCall(chatId, true, true);
      }

      joinParams = await this.ntg.createCall(chatId);
      const params = await this.withConnectionParams(async () => {
        joinAttempted = true;
        return this.adapter.joinGroupCall(inputCall, joinParams!, {
          ...options,
          muted: true,
          videoStopped: true,
        });
      }, 'JoinGroupCall succeeded but no UpdateGroupCallConnection was received');
      await this.ntg.mute(chatId);
      if (options.paused) {await this.ntg.pause(chatId); this.pausedGroups.add(chatId);}
      this.wireNative();
      await this.ntg.connect(chatId, params, false);
      await this.ntg.mute(chatId); // see joinInner(): a mute before connect() does not hold
      if (this.disposed) {throw new ClientDisposedError();}
      const idleConnectFailed = this.joinConnectFailed.get(chatId);
      if (idleConnectFailed !== undefined) {
        this.joinConnectFailed.delete(chatId);
        throw new Error(`native connection ${connectionStateName(idleConnectFailed)} during join`);
      }

      const ssrc = extractSsrc(joinParams);
      this.calls.set(chatId, {
        chatId,
        call: inputCall,
        ssrc,
        source: { kind: 'shell', command: '' }, // idle: no media source
        videoActive: false,
        presentationActive: false,
        muted: true,
        autoLeave: false,
        joinedAt: Date.now(),
      });
      this.groupJoinOptions.set(chatId, { ...options });
      if (options.muted !== true) {this.idleMuted.add(chatId);}
      this.scheduleIdleTimer(chatId);
      this.wireNative();
      await this.persistGroup(chatId);
      return { chatId, call: inputCall, ssrc };
    } catch (err) {
      this.calls.delete(chatId);
      this.videoState.delete(chatId);
      this.ended.delete(chatId);
      await this.ntg.stop(chatId).catch(() => { /* already stopped */ });
      if (joinAttempted && inputCall !== undefined && joinParams !== undefined) {
        await this.adapter.leaveGroupCall(inputCall, extractSsrc(joinParams)).catch(() => {
          /* join failed or participant already gone */
        });
      }
      throw err;
    } finally {
      this.joining.delete(chatId);
    }
  }

  private allocateFeatureId(): bigint {
    const id = --TgCallsClient.nextFeatureId;
    this.featureNativeIds.add(id);
    return id;
  }
  /** Retire a synthetic handle once its native call is stopped; keeps the set bounded. */
  private releaseFeatureId(id: bigint): void { this.featureNativeIds.delete(id); }
  private nativeGroupId(id: bigint): bigint { return this.viewers.get(id)?.nativeId ?? id; }
  private publicGroupId(nativeId: bigint): bigint {
    for (const [id, viewer] of this.viewers) if (viewer.nativeId === nativeId) return id;
    return nativeId;
  }

  /** Prepare an RTMP publisher; options.source starts the actual ffmpeg upload. */
  async joinRtmp(chat: ChatRef, url: string, key: string, options: RtmpPublisherOptions & {
    source?: AudioSource; video?: VideoOptions; allowCreate?: boolean;
  } = {}): Promise<RtmpPublisher> {
    const id = await this.resolveChatId(chat);
    const adapter = this.adapter as MTProtoAdapter & { getGroupCallInfo?: (call: unknown) => Promise<{ rtmpStream: boolean }> };
    if (!adapter.getGroupCallInfo) throw new Error('RTMP publishing needs group metadata adapter support');
    requireMediaExecutable(options.ffmpegPath ?? this.opts.ffmpegPath ?? 'ffmpeg', 'ffmpeg');
    const publisher = new RtmpPublisher(url, key, { ffmpegPath: this.opts.ffmpegPath, logger: this.opts.logger, ...options });
    const call = await adapter.getGroupCall(id, options.allowCreate === true, true);
    const info = await adapter.getGroupCallInfo(call);
    if (!info.rtmpStream) throw new Error('Existing voice chat is not an RTMP stream');
    return this.publisherOperation(id, async () => {
      const previous = this.publishers.get(id);
      if (previous) await previous.close();
      this.publishers.set(id, publisher);
      try { if (options.source) await publisher.play(options.source, options.video); }
      catch (error) { this.publishers.delete(id); await publisher.close(); throw error; }
      return publisher;
    });
  }

  async getStreamRtmpUrl(chat: ChatRef): Promise<{ url: string; key: string }> {
    const adapter = this.adapter as MTProtoAdapter & { getStreamRtmpUrl?: (id: bigint, options: { revoke: false }) => Promise<{ url: string; key: string }> };
    if (!adapter.getStreamRtmpUrl) throw new Error('This adapter cannot fetch RTMP endpoints');
    return adapter.getStreamRtmpUrl(await this.resolveChatId(chat), { revoke: false });
  }

  /** Join with server-selected stream mode. RTC is refused unless explicitly allowed. */
  async joinStreamMode(chat: ChatRef, options: { requireStream?: boolean } = {}): Promise<JoinResult & { mode: 'RTC' | 'STREAM' | 'RTMP' }> {
    const id = await this.resolveChatId(chat);
    if (this.calls.has(id) || this.joining.has(id)) throw new AlreadyInCallError(id);
    const adapter = this.adapter as MTProtoAdapter & Partial<BroadcastAdapterPort> & {
      getGroupCallInfo?: (call: unknown) => Promise<{ streamDcId?: number }>;
    };
    if (!adapter.getGroupCallInfo || !adapter.getStreamChannels || !adapter.downloadStreamChunk) throw new Error('This adapter does not support broadcast viewing');
    this.wireBroadcast();
    this.joining.add(id);
    const viewer: ViewerSession = { nativeId: this.allocateFeatureId(), call: undefined, dcId: 0, source: 0, mode: 'RTC', options };
    this.viewers.set(id, viewer);
    try {
      await this.initializeState();
      this.wireNative();
      await this.prepareViewer(id, viewer);
      await this.persistGroup(id);
      return { chatId: id, call: viewer.call, ssrc: viewer.source, mode: viewer.mode };
    } catch (error) {
      await this.leaveResolved(id);
      throw error;
    } finally { this.joining.delete(id); }
  }

  private async prepareViewer(id: bigint, viewer: ViewerSession, signal?: AbortSignal): Promise<{ call: unknown; dcId: number }> {
    const adapter = this.adapter as MTProtoAdapter & BroadcastAdapterPort & {
      getGroupCallInfo(call: unknown): Promise<{ streamDcId?: number }>;
    };
    signal?.throwIfAborted();
    viewer.call = await adapter.getGroupCall(id, false);
    const info = await adapter.getGroupCallInfo(viewer.call);
    signal?.throwIfAborted();
    const payload = await this.ntg.createCall(viewer.nativeId);
    viewer.source = extractSsrc(payload);
    let joined = false;
    try {
      const params = await this.withConnectionParams(async () => {
        joined = true;
        return adapter.joinGroupCall(viewer.call, payload, { muted: true, videoStopped: true });
      }, 'Broadcast join returned no connection parameters');
      signal?.throwIfAborted();
      const connection = JSON.parse(params) as { stream?: boolean; rtmp?: boolean };
      viewer.mode = connection.stream === true ? connection.rtmp === true ? 'RTMP' : 'STREAM' : 'RTC';
      if (viewer.options.requireStream !== false && viewer.mode === 'RTC') throw new Error('Server selected RTC; stream mode is unavailable');
      viewer.dcId = info.streamDcId ?? 0;
      if (viewer.mode !== 'RTC') {
        if (!Number.isInteger(viewer.dcId) || viewer.dcId < 1) throw new Error('Broadcast stream has no valid media DC');
        if (!viewer.controller) viewer.controller = new BroadcastController({
          handle: viewer.nativeId, call: viewer.call, dcId: viewer.dcId,
          native: {
            sendBroadcastPart: (_handle, segment, part, status, quality, bytes) => this.ntg.sendBroadcastPart(viewer.nativeId, segment, part, status, quality, bytes as unknown as Buffer),
            sendBroadcastTimestamp: (_handle, timestamp) => this.ntg.sendBroadcastTimestamp(viewer.nativeId, timestamp),
          },
          adapter, logger: this.opts.logger,
          rejoin: async (abort) => {
            // Controller has drained native requests; never stop the controller from its own hook.
            const old = this.calls.get(id), oldNativeId = viewer.nativeId;
            await this.recordingOperation(id, () => this.stopRecordingInner(id, 'rejoin'));
            viewer.nativeId = this.allocateFeatureId();
            await this.ntg.stop(oldNativeId);
            this.releaseFeatureId(oldNativeId);
            if (old) await adapter.leaveGroupCall(old.call, old.ssrc).catch(() => {});
            return this.prepareViewer(id, viewer, abort);
          },
          onError: (error) => this.emit('broadcastError', id, error),
        });
      }
      await this.ntg.setStreamSources(viewer.nativeId, StreamMode.PLAYBACK, {
        microphone: { mediaSource: MediaSource.EXTERNAL, sampleRate: 48000, channelCount: 1, input: '', keepOpen: true, format: Format.PCM },
        camera: { mediaSource: MediaSource.EXTERNAL, width: 1280, height: 720, fps: 25, input: '', keepOpen: true, format: Format.I420 },
        screen: { mediaSource: MediaSource.EXTERNAL, width: 1280, height: 720, fps: 25, input: '', keepOpen: true, format: Format.I420 },
      });
      await this.ntg.mute(viewer.nativeId);
      await this.ntg.connect(viewer.nativeId, params, false);
      signal?.throwIfAborted();
      this.calls.set(id, { chatId: id, call: viewer.call, ssrc: viewer.source, source: { kind: 'shell', command: '' },
        videoActive: false, presentationActive: false, muted: true, autoLeave: false, joinedAt: Date.now() });
      return { call: viewer.call, dcId: viewer.dcId };
    } catch (error) {
      if (joined) await adapter.leaveGroupCall(viewer.call, viewer.source).catch(() => {});
      await this.ntg.stop(viewer.nativeId).catch(() => {});
      throw error;
    }
  }

  // ---------------------------------------------------------------- control

  /**
   * Leave the call: native stop + phone.leaveGroupCall.
   * Both steps are best-effort so a half-dead call still cleans up.
   */
  async leave(chatId: ChatRef): Promise<void> {
    const id = await this.resolveChatId(chatId);
    await this.publisherOperation(id, async () => {
      const publisher = this.publishers.get(id);
      if (publisher) { await publisher.close(); this.publishers.delete(id); }
    });
    await this.leaveResolved(id);
    this.pausedGroups.delete(id);
    this.groupJoinOptions.delete(id);
    this.recordingSegments.delete(id);
    this.recordingBaseTargets?.delete(id);
    await this.persistGroup(id, true);
  }

  /** Stop local media and leave MTProto using the call metadata captured before cleanup. */
  private leaveResolved(id: bigint): Promise<void> {
    const pending = this.pendingLeave.get(id);
    if (pending !== undefined) {return pending;}

    const active = this.calls.get(id);
    const viewer = this.viewers.get(id);
    this.clearIdleTimer(id);
    this.pacedAudioQueues.get(viewer?.nativeId ?? id)?.interrupt();
    this.pacedAudioQueues.delete(viewer?.nativeId ?? id);
    this.calls.delete(id);
    this.videoState.delete(id);
    this.ended.delete(id);
    this.idleMuted.delete(id);
    this.playing.delete(id);
    this.skipped.delete(id);
    this.groupPlayback.delete(id);
    this.pausedGroups.delete(id);
    this.playlists.delete(id);
    this.playbackControls.delete(id);

    let finish!: () => void;
    const cleanup = new Promise<void>((resolve) => { finish = resolve; });
    this.pendingLeave.set(id, cleanup);
    void (async () => {
      try {
        try { await this.recordingOperation(id, () => this.stopRecordingInner(id, 'leave')); }
        catch (error) { this.emit('recordingError', id, error instanceof Error ? error : new Error(String(error))); }
        this.groupParticipants.get(id)?.close();
        this.groupParticipants.delete(id);
        try { await viewer?.controller?.stop(); } catch (error) { this.opts.logger?.error('[tgcalls-js] viewer stop failed:', error); }
        this.viewers.delete(id);
        try {
          await this.ntg.stop(viewer?.nativeId ?? id);
        } catch { /* already stopped */ }
        this.releaseFeatureId(viewer?.nativeId ?? id);
        if (active?.presentationActive) {
          try {
            await this.adapter.leavePresentationCall(active.call);
          } catch { /* presentation may already be gone */ }
        }
        if (active) {
          try {
            await this.adapter.leaveGroupCall(active.call, active.ssrc);
          } catch { /* call may already be gone */ }
        }
      } finally {
        if (this.pendingLeave.get(id) === cleanup) {
          this.pendingLeave.delete(id);
        }
        finish();
      }
    })();
    return cleanup;
  }

  async pause(chatId: ChatRef): Promise<boolean> {
    const id = await this.resolveChatId(chatId);
    const ok = await this.ntg.pause(this.nativeGroupId(id));
    this.pausedGroups.add(id);
    await this.persistGroup(id);
    return ok;
  }

  async resume(chatId: ChatRef): Promise<boolean> {
    const id = await this.resolveChatId(chatId);
    const ok = await this.ntg.resume(this.nativeGroupId(id));
    this.pausedGroups.delete(id);
    const skipped = this.skipped.get(id), active = this.calls.get(id);
    if (skipped && active) {
      this.skipped.delete(id);
      active.source = skipped;
      this.clearIdleTimer(id);
    }
    await this.persistGroup(id);
    return ok;
  }

  /** Stop sending our audio and show us as muted in Telegram. */
  async mute(chat: ChatRef | ConferenceHandle): Promise<boolean> {
    return this.setMuted(chat, true);
  }

  /** Send our audio again and show us as unmuted in Telegram. */
  async unmute(chat: ChatRef | ConferenceHandle): Promise<boolean> {
    return this.setMuted(chat, false);
  }

  private async setMuted(chat: ChatRef | ConferenceHandle, muted: boolean): Promise<boolean> {
    if (typeof chat === 'object') {
      const ok = await this.conferences().setMuted(chat, muted);
      await this.publishMuted(this.conferences().getCallRef(chat), 'self', muted);
      return ok;
    }
    const id = await this.resolveChatId(chat);
    const nativeId = this.nativeGroupId(id);
    const ok = muted ? await this.ntg.mute(nativeId) : await this.ntg.unmute(nativeId);
    this.idleMuted.delete(id);
    const active = this.calls.get(id);
    if (active) {
      active.muted = muted;
      if (!this.viewers.has(id)) {await this.publishMuted(active.call, this.groupJoinOptions.get(id)?.joinAs ?? 'self', muted);}
    }
    await this.persistGroup(id);
    return ok;
  }

  /** Tell Telegram about a local mute change. The native change already applied, so a refusal is only logged. */
  private async publishMuted(call: unknown, participant: ChatRef | 'self', muted: boolean): Promise<void> {
    try {
      await this.adapter.editGroupCallParticipant?.(call, participant, { muted });
    } catch (error) {
      this.opts.logger?.error(`[tgcalls-js] Telegram rejected the ${muted ? 'mute' : 'unmute'}:`, error);
    }
  }

  /** Seconds streamed so far. */
  async time(chatId: ChatRef): Promise<number> {
    const id = await this.resolveChatId(chatId);
    const t = await this.ntg.time(this.nativeGroupId(id), StreamMode.CAPTURE);
    return Number(t);
  }

  /**
   * The four-emoji key fingerprint of the call (both sides must see the same
   * emojis — the out-of-band check against a man in the middle). Returns `null`
   * when we are not in that call or the native core has not computed it yet.
   */
  async getEmojiFingerprint(chat: ChatRef | ConferenceHandle): Promise<string | null> {
    if (typeof chat === 'object') return this.conferences().getEmojiFingerprint(chat);
    const id = await this.resolveChatId(chat);
    if (!this.calls.has(id) && !this.activeCallPeers().includes(id)) {return null;}
    try {
      const emojis = await this.ntg.getEmojisFingerprint(this.nativeGroupId(id));
      return emojis && emojis.length > 0 ? emojis : null;
    } catch {
      return null;
    }
  }

  /** How the native core is currently carrying the media: RTC, STREAM or RTMP. */
  async getConnectionMode(chat: ChatRef): Promise<string | null> {
    const id = await this.resolveChatId(chat);
    try {
      const mode = await this.ntg.getConnectionMode(this.nativeGroupId(id));
      return new Map<number, string>([[ConnectionMode.NONE, 'NONE'], [ConnectionMode.RTC, 'RTC'],
        [ConnectionMode.STREAM, 'STREAM'], [ConnectionMode.RTMP, 'RTMP']]).get(mode) ?? String(mode);
    } catch {
      return null;
    }
  }

  /** List local hardware audio/video devices (microphone, speaker, camera, screen) detected by ntgcalls. */
  static getMediaDevices(): MediaDevices {
    return NTgCalls.getMediaDevices();
  }

  /** List local hardware audio/video devices detected by ntgcalls. */
  getMediaDevices(): MediaDevices {
    return NTgCalls.getMediaDevices();
  }

  /** Native ntgcalls binding health check (returns `"pong"`). */
  static nativePing(): string {
    return NTgCalls.ping();
  }

  /** Configure native ntgcalls C++ log verbosity (`LogLevel.DEBUG`..`LogLevel.SILENT`). */
  static setNativeLogLevel(level: LogLevel): void {
    setLogLevel(level);
  }

  /**
   * Measure round-trip MTProto ping latency to Telegram in milliseconds
   * (matching `pytgcalls.ping`). Falls back to `getSelfInfo()` on custom adapters.
   */
  async ping(): Promise<number> {
    if (typeof this.adapter.ping === 'function') {
      return await this.adapter.ping();
    }
    const start = performance.now();
    if (typeof this.adapter.getSelfInfo === 'function') {
      await this.adapter.getSelfInfo();
    }
    return Number((performance.now() - start).toFixed(2));
  }

  /** Native WebRTC CPU usage percentage reported by ntgcalls (`-1` when no active sampling window). */
  async cpuUsage(): Promise<number> {
    return await this.ntg.cpuUsage();
  }

  /** Native media state (`muted`, `videoPaused`, `videoStopped`, `presentationPaused`, `presentationStopped`). */
  async getMediaState(chat: ChatRef | ConferenceHandle): Promise<MediaState | null> {
    const { nativeId } = await this.resolveExternalTarget(chat);
    try {
      return await this.ntg.getState(nativeId);
    } catch {
      return null;
    }
  }

  /**
   * Route incoming call audio directly to a local hardware speaker (`MediaSource.DEVICE`)
   * so you can listen to a Telegram voice chat, P2P call, or conference on your computer.
   * Replaces `onAudioFrame` delivery in that call; not possible while a group call is recorded.
   */
  async enableSpeakerOutput(
    chat: ChatRef | ConferenceHandle,
    speaker?: string | DeviceInfo,
    options: { sampleRate?: number; channels?: 1 | 2 } = {},
  ): Promise<void> {
    const { publicId, nativeId } = await this.resolveExternalTarget(chat);
    const sinks: MediaDescription = {
      microphone: {
        mediaSource: MediaSource.DEVICE,
        input: resolveDeviceMetadata('speaker', speaker),
        sampleRate: options.sampleRate ?? 48000,
        channelCount: options.channels ?? 2,
        keepOpen: true,
      },
    };
    if (typeof chat === 'object') {
      if (await this.addConferenceSinks(chat, sinks)) {return;}
    } else if (this.calls.has(publicId)) {
      await this.recordingOperation(publicId, async () => {
        if (this.recordings.has(publicId) || this.folderRecorders.has(publicId)) {
          throw new TgCallsError('Cannot route audio to a speaker while recording; call stopRecording() first');
        }
        if (this.viewers.has(publicId)) {
          await this.ntg.setStreamSources(this.nativeGroupId(publicId), StreamMode.PLAYBACK, sinks);
        } else {
          await this.applyGroupSinks(publicId, sinks);
        }
      });
      return;
    }
    await this.ntg.setStreamSources(nativeId, StreamMode.PLAYBACK, sinks);
  }

  /**
   * Swap the audio source of an active call without leaving (queue support).
   * Use on streamEnd to start the next track in the same call.
   */
  async setSource(chatId: ChatRef, source: AudioSource, playback?: PlaybackFilterOptions): Promise<void> {
    const id = await this.resolveChatId(chatId);
    // Probing a file takes time: run switches in call order so the last one wins.
    await this.inOrder(this.sourceSwitches, id, () => this.applySource(id, source, playback));
  }

  private inOrder<T>(operations: Map<bigint, Promise<unknown>>, id: bigint, work: () => Promise<T>): Promise<T> {
    const current = (operations.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    operations.set(id, current);
    void current.finally(() => { if (operations.get(id) === current) {operations.delete(id);} }).catch(() => {});
    return current;
  }

  /**
   * Restart the current file/url track with the current volume, speed and filter,
   * from `seconds` or where it is now. A paused track stays paused.
   */
  private restartSource(id: bigint, seconds?: number): Promise<void> {
    return this.inOrder(this.sourceSwitches, id, async () => {
      const source = this.calls.get(id)?.source;
      if (source?.kind !== 'file' && source?.kind !== 'url') {return;}
      const from = this.playing.get(id);
      const streamed = seconds === undefined ? await this.time(id).catch(() => 0) : 0;
      const startSec = seconds ?? (from?.startSec ?? 0) + streamed * (from?.rate ?? 1);
      const paused = this.pausedGroups.has(id);
      await this.applySource(id, source, startSec > 0 || seconds !== undefined ? { startSec } : undefined);
      if (paused) {await this.pause(id);}
    });
  }

  private async applySource(id: bigint, source: AudioSource, playback?: PlaybackFilterOptions): Promise<void> {
    if (!this.calls.has(id)) {
      throw new Error(`No active call in chat ${id}`);
    }
    if (this.viewers.has(id) && this.viewers.get(id)!.mode !== 'RTC') throw new Error('Stream viewers cannot capture media; use joinRtmp for publishing');
    const controls = this.playbackControls.get(id);
    const effectivePlayback: PlaybackFilterOptions | undefined = playback || controls
      ? {
          volume: playback?.volume ?? controls?.volume ?? 100,
          speed: playback?.speed ?? controls?.speed ?? 1,
          filter: playback?.filter ?? controls?.filter ?? 'off',
          ...(playback?.startSec !== undefined ? { startSec: playback.startSec } : {}),
        }
      : undefined;
    const mic = source.kind === 'device' && source.microphone === false
      ? undefined
      : await playbackAudioDescription(source, this.opts, effectivePlayback, this.videoState.has(id));
    if (!this.calls.has(id)) {throw new Error(`No active call in chat ${id}`);} // left while probing the file
    const media: Record<string, unknown> = mic ? { microphone: mic } : {};
    // ntgcalls removes any device missing from the description, so rebuild the
    // video channel (camera/screen) from the new source or it would vanish.
    const vs = this.videoState.get(id);
    if (vs !== undefined) {
      if (source.kind === 'shell' || source.kind === 'external') {
        this.videoState.delete(id); // shell/external = audio-only, video channel ends
      } else if (source.kind === 'device') {
        media[vs.device] = deviceVideoDescription(
          vs.device,
          vs.device === 'screen' ? source.screen : source.camera,
          vs.target,
        );
      } else {
        const srcPath = source.kind === 'file' ? source.path : source.url;
        const probed = await probeVideo(srcPath, this.opts, vs.target);
        media[vs.device] = videoDescription(source, probed, this.opts, effectivePlayback);
      }
    }
    this.ended.delete(id);
    await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.CAPTURE, media);
    this.playing.set(id, { startSec: effectivePlayback?.startSec ?? 0, rate: playbackRate(effectivePlayback), startedAt: Date.now() });
    // A new source plays even while the call is paused.
    this.pausedGroups.delete(id);
    this.skipped.delete(id);
    const active = this.calls.get(id);
    if (active) {
      active.source = source;
      // setStreamSources REPLACES all devices: mirror what was actually sent so
      // videoActive cannot stay true after switching to an audio-only source.
      active.videoActive = media.camera !== undefined || media.screen !== undefined;
      if (active.videoActive === false) {active.presentationActive = false;}
    }
    if (this.isIdleSource(source)) {
      this.scheduleIdleTimer(id);
    } else {
      this.clearIdleTimer(id);
      if (this.idleMuted.has(id)) {await this.setMuted(id, false);}
    }
    await this.persistGroup(id);
  }

  private ensurePlaybackControls(id: bigint): PlaybackControls {
    let controls = this.playbackControls.get(id);
    if (!controls) {
      controls = { volume: 100, speed: 1, loop: 'off', filter: 'off' };
      this.playbackControls.set(id, controls);
    }
    return controls;
  }

  /**
   * Seek the current file/url track to `seconds` (>= 0) by restarting the
   * ffmpeg pipeline at `-ss <seconds>` while preserving volume, speed, and video.
   */
  async seek(chat: ChatRef, seconds: number): Promise<void> {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new TgCallsError('Seek position must be a non-negative finite number of seconds');
    }
    const id = await this.resolveChatId(chat);
    const active = this.calls.get(id);
    if (!active) {throw new Error(`No active call in chat ${id}`);}
    if (active.source.kind !== 'file' && active.source.kind !== 'url') {
      throw new Error(`Cannot seek a ${active.source.kind} source — seek requires a file or url source`);
    }
    await this.restartSource(id, seconds);
  }

  /**
   * Set playback volume percentage (0..200, default 100). If a file/url track is
   * active, reapplies the ffmpeg audio filter immediately from the current position.
   */
  async setVolume(chat: ChatRef, percent: number): Promise<void> {
    if (!Number.isFinite(percent) || percent < 0 || percent > 200) {
      throw new Error('Volume must be a finite number between 0 and 200');
    }
    const id = await this.resolveChatId(chat);
    this.ensurePlaybackControls(id).volume = percent;
    await this.restartSource(id);
  }

  /**
   * Set playback speed multiplier (0.5..2.0, default 1.0). If a file/url track is
   * active, reapplies audio `atempo` (and video `setpts`) immediately.
   */
  async setSpeed(chat: ChatRef, rate: number): Promise<void> {
    if (!Number.isFinite(rate) || rate < 0.5 || rate > 2.0) {
      throw new Error('Speed must be a finite number between 0.5 and 2.0');
    }
    const id = await this.resolveChatId(chat);
    this.ensurePlaybackControls(id).speed = rate;
    await this.restartSource(id);
  }

  /** Set playlist loop mode: `'off'` (default), `'one'` (repeat current), or `'all'` (rotate queue). */
  async setLoop(chat: ChatRef, mode: LoopMode): Promise<void> {
    if (mode !== 'off' && mode !== 'one' && mode !== 'all') {
      throw new Error(`Invalid loop mode "${String(mode)}" — expected 'off', 'one', or 'all'`);
    }
    const id = await this.resolveChatId(chat);
    this.ensurePlaybackControls(id).loop = mode;
  }

  /** Current playlist loop mode for this chat (sync; resolved aliases only). */
  getLoop(chat: ChatRef): LoopMode {
    const id = this.cachedChatId(chat);
    return id === undefined ? 'off' : (this.playbackControls.get(id)?.loop ?? 'off');
  }

  /** Current volume/speed/loop/filter settings for this chat (sync; resolved aliases only). */
  getPlaybackControls(chat: ChatRef): PlaybackControls {
    const id = this.cachedChatId(chat);
    const controls = id === undefined ? undefined : this.playbackControls.get(id);
    return controls ? { ...controls } : { volume: 100, speed: 1, loop: 'off', filter: 'off' };
  }

  /**
   * Apply a real-time ffmpeg audio filter preset (`'bassboost'`, `'nightcore'`,
   * `'vaporwave'`, `'8d'`, `'karaoke'`, `'treble'`, `'normalizer'`, `'echo'`, `'off'`)
   * or custom `{ custom: string }` filter expression. Reapplies immediately at the
   * current playback position for active file/url sources.
   */
  async setAudioFilter(chat: ChatRef, filter: AudioFilterPreset): Promise<void> {
    resolveAudioFilterExpression(filter); // validates preset or custom expression
    const id = await this.resolveChatId(chat);
    this.ensurePlaybackControls(id).filter = filter;
    await this.restartSource(id);
  }

  /** Current audio filter preset for this chat (sync; resolved aliases only). */
  getAudioFilter(chat: ChatRef): AudioFilterPreset {
    const id = this.cachedChatId(chat);
    return id === undefined ? 'off' : (this.playbackControls.get(id)?.filter ?? 'off');
  }

  // ------------------------------------------------ group participant controls

  /** Fetch and return the current participant snapshot for an active group call. */
  async getParticipants(chat: ChatRef): Promise<ParticipantInfo[]> {
    const id = await this.resolveChatId(chat);
    const active = this.calls.get(id);
    if (!active) {throw new Error(`No active call in chat ${id}`);}
    const controller = await this.ensureParticipants(id, active.call);
    return controller.registry.snapshot();
  }

  /** Edit a participant's state in an active group call (mute, volume, raiseHand, video). */
  async editParticipant(
    chat: ChatRef,
    participant: ChatRef | 'self',
    options: EditParticipantOptions,
  ): Promise<void> {
    const id = await this.resolveChatId(chat);
    const active = this.calls.get(id);
    if (!active) {throw new Error(`No active call in chat ${id}`);}
    if (!this.adapter.editGroupCallParticipant) {
      throw new Error('This adapter does not support phone.editGroupCallParticipant');
    }
    await this.adapter.editGroupCallParticipant(active.call, participant, options);
  }

  /** Raise or lower our own hand in an active group voice chat. */
  async setRaiseHand(chat: ChatRef, raised: boolean): Promise<void> {
    await this.editParticipant(chat, 'self', { raiseHand: raised });
  }

  /** Mute or unmute a participant in an active group voice chat (requires admin rights). */
  async muteParticipant(chat: ChatRef, participant: ChatRef, muted = true): Promise<void> {
    await this.editParticipant(chat, participant, { muted });
  }

  /** Set a participant's volume in an active group voice chat (0..200%, where 100% = Telegram 10000). */
  async setParticipantVolume(chat: ChatRef, participant: ChatRef, percent: number): Promise<void> {
    if (!Number.isFinite(percent) || percent < 0 || percent > 200) {
      throw new Error('Participant volume must be a finite number between 0 and 200');
    }
    await this.editParticipant(chat, participant, { volume: Math.round(percent * 100) });
  }

  private async resolveGroupCallRef(chat: ChatRef): Promise<{ id: bigint; call: unknown }> {
    const id = await this.resolveChatId(chat);
    const active = this.calls.get(id);
    if (active?.call) {
      return { id, call: active.call };
    }
    const call = await this.adapter.getGroupCall(id, false);
    return { id, call };
  }

  /** Change the group voice chat title (e.g. `"Now Playing: ..."`). Requires admin rights. */
  async setCallTitle(chat: ChatRef, title: string): Promise<void> {
    if (typeof title !== 'string' || /[\0\r\n]/.test(title)) {
      throw new Error('Call title must be a single-line string');
    }
    if (!this.adapter.editGroupCallTitle) {
      throw new Error('This adapter does not support phone.editGroupCallTitle');
    }
    const { call } = await this.resolveGroupCallRef(chat);
    await this.adapter.editGroupCallTitle(call, title);
  }

  /**
   * End/discard the entire group voice chat for all participants (`phone.discardGroupCall`,
   * requires admin rights) and clean up any local call session for that chat.
   */
  async endGroupCall(chat: ChatRef): Promise<void> {
    if (!this.adapter.discardGroupCall) {
      throw new Error('This adapter does not support phone.discardGroupCall');
    }
    const { id, call } = await this.resolveGroupCallRef(chat);
    await this.adapter.discardGroupCall(call);
    if (this.calls.has(id) || this.viewers.has(id) || this.publishers.has(id)) {
      await this.leave(id).catch(() => {});
    }
  }

  /** Export a shareable invite link (`https://t.me/...?videochat=...`) for the group voice chat. */
  async exportCallInvite(chat: ChatRef, options: { canSelfUnmute?: boolean } = {}): Promise<string> {
    if (!this.adapter.exportGroupCallInvite) {
      throw new Error('This adapter does not support phone.exportGroupCallInvite');
    }
    const { call } = await this.resolveGroupCallRef(chat);
    return await this.adapter.exportGroupCallInvite(call, options);
  }

  /** Start or stop Telegram's native server-side voice chat recording (`phone.toggleGroupCallRecord`). */
  async toggleNativeRecording(chat: ChatRef, enabled: boolean, options: NativeRecordingOptions = {}): Promise<void> {
    if (!this.adapter.toggleGroupCallRecord) {
      throw new Error('This adapter does not support phone.toggleGroupCallRecord');
    }
    const { call } = await this.resolveGroupCallRef(chat);
    await this.adapter.toggleGroupCallRecord(call, {
      start: Boolean(enabled),
      ...options,
    });
  }

  // ------------------------------------------------------------- playlist

  /**
   * Join the voice chat (if not already in one) and start playing `source` now,
   * replacing any current track. The call is kept open (autoLeave off) so the
   * playlist controls when to leave; use enqueue()/then() to queue more tracks.
   */
  async play(chat: ChatRef, source: AudioSource, options: JoinOptions = {}): Promise<JoinResult> {
    const id = await this.resolveChatId(chat);
    return this.inOrder(this.playlistOperations, id, async () => {
      if (!this.calls.has(id)) {
        const res = await this.join(id, source, { autoLeave: false, ...options });
        this.ensurePlaylist(id);
        return res;
      }
      this.ensurePlaylist(id);
      await this.setSource(id, source);
      const active = this.calls.get(id)!;
      return { chatId: id, call: active.call, ssrc: active.ssrc };
    });
  }

  /**
   * Queue a track to play after the current one finishes. If no call is active,
   * joins and starts it; if the call is idle, starts it immediately; otherwise
   * appends to the queue. Alias: then().
   */
  async enqueue(chat: ChatRef, source: AudioSource): Promise<void> {
    await this.addTrack(chat, source, 'push');
  }

  private async addTrack(chat: ChatRef, source: AudioSource, position: 'push' | 'unshift'): Promise<void> {
    const id = await this.resolveChatId(chat);
    await this.inOrder(this.playlistOperations, id, async () => {
      const pl = this.ensurePlaylist(id);
      const active = this.calls.get(id);
      if (!active) {
        await this.join(id, source, { autoLeave: false });
        return;
      }
      if (this.isIdleSource(active.source)) {
        await this.setSource(id, source);
        return;
      }
      pl.queue[position](source);
      await this.persistGroup(id);
    });
  }

  /** Alias of enqueue(): queue a track after the current one. */
  async then(chat: ChatRef, source: AudioSource): Promise<void> {
    return this.enqueue(chat, source);
  }

  /**
   * Skip to the next queued track (or the hold track). With loop `'all'`, the
   * skipped track moves to the end of the queue. With nothing queued, pauses
   * playback (the call stays open): a new track starts at once, resume()
   * continues the skipped one.
   */
  async skip(chat: ChatRef): Promise<void> {
    const id = await this.resolveChatId(chat);
    await this.inOrder(this.playlistOperations, id, async () => {
      const active = this.calls.get(id);
      if (!active) {
        throw new Error(`No active call in chat ${id}`);
      }
      const pl = this.ensurePlaylist(id);
      const current = this.isIdleSource(active.source) ? null : active.source;
      const rotate = current !== null && this.playbackControls.get(id)?.loop === 'all';
      const queued = pl.queue.shift();
      const next = queued ?? (rotate ? current : pl.hold);
      if (next) {
        await this.setSource(id, next);
        if (rotate && queued) {
          pl.queue.push(current);
          await this.persistGroup(id);
        }
        return;
      }
      await this.ntg.pause(this.nativeGroupId(id));
      if (current) {
        this.skipped.set(id, current);
        active.source = { kind: 'shell', command: '' };
      }
      this.scheduleIdleTimer(id);
      await this.persistGroup(id);
    });
  }

  /**
   * Insert a track at the front of the queue (to play immediately after the
   * current track). If no call is active, joins and starts playing immediately;
   * if the call is idle, starts playing immediately.
   */
  async playNext(chat: ChatRef, source: AudioSource): Promise<void> {
    await this.addTrack(chat, source, 'unshift');
  }

  /** Remove and return the queued track at zero-based `index` (or `null` if out of range). */
  async removeQueueTrack(chat: ChatRef, index: number): Promise<AudioSource | null> {
    const id = await this.resolveChatId(chat);
    const pl = this.playlists.get(id);
    if (!pl || !Number.isInteger(index) || index < 0 || index >= pl.queue.length) {
      return null;
    }
    const [removed] = pl.queue.splice(index, 1);
    await this.persistGroup(id);
    return removed ?? null;
  }

  /** Move a queued track from `fromIndex` to `toIndex`. Returns `true` if moved. */
  async moveQueueTrack(chat: ChatRef, fromIndex: number, toIndex: number): Promise<boolean> {
    const id = await this.resolveChatId(chat);
    const pl = this.playlists.get(id);
    if (
      !pl ||
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex < 0 ||
      fromIndex >= pl.queue.length ||
      toIndex < 0 ||
      toIndex >= pl.queue.length
    ) {
      return false;
    }
    if (fromIndex === toIndex) {return true;}
    const [item] = pl.queue.splice(fromIndex, 1);
    if (!item) {return false;}
    pl.queue.splice(toIndex, 0, item);
    await this.persistGroup(id);
    return true;
  }

  /** Randomly shuffle the pending queue in place (Fisher-Yates) and return a copy. */
  async shuffleQueue(chat: ChatRef): Promise<AudioSource[]> {
    const id = await this.resolveChatId(chat);
    const pl = this.playlists.get(id);
    if (!pl || pl.queue.length <= 1) {
      return [...(pl?.queue ?? [])];
    }
    for (let i = pl.queue.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = pl.queue[i]!;
      pl.queue[i] = pl.queue[j]!;
      pl.queue[j] = tmp;
    }
    await this.persistGroup(id);
    return [...pl.queue];
  }

  private clearIdleTimer(id: bigint): void {
    const t = this.idleTimers.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      this.idleTimers.delete(id);
    }
  }

  private scheduleIdleTimer(id: bigint): void {
    this.clearIdleTimer(id);
    const timeoutMs = this.groupJoinOptions.get(id)?.idleTimeoutMs ?? this.opts.idleTimeoutMs;
    if (!timeoutMs || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.idleTimers.delete(id);
      const pl = this.playlists.get(id);
      if (this.calls.has(id) && (!pl || (pl.queue.length === 0 && pl.hold === null))) {
        this.leave(id).catch(() => {});
      }
    }, timeoutMs);
    this.idleTimers.set(id, timer);
  }

  /** Set a track looped while the queue is empty (hold music). Pass null to clear. */
  async playOnHold(chat: ChatRef, source: AudioSource | null): Promise<void> {
    const id = await this.resolveChatId(chat);
    this.ensurePlaylist(id).hold = source;
    await this.persistGroup(id);
  }

  /** Clear the queue and the hold track (the current track keeps playing). */
  async clearQueue(chat: ChatRef): Promise<void> {
    const id = await this.resolveChatId(chat);
    const pl = this.playlists.get(id);
    if (pl) {pl.queue = []; pl.hold = null;}
    await this.persistGroup(id);
  }

  /** The source currently playing in this chat, or null. Sync (resolved aliases only). */
  getCurrent(chat: ChatRef): AudioSource | null {
    return this.getCall(chat)?.source ?? null;
  }

  /** A copy of the queued tracks for this chat. Sync (resolved aliases only). */
  getQueue(chat: ChatRef): AudioSource[] {
    const id = this.cachedChatId(chat);
    if (id === undefined) {return [];}
    return [...(this.playlists.get(id)?.queue ?? [])];
  }

  private ensurePlaylist(id: bigint): { queue: AudioSource[]; hold: AudioSource | null } {
    let pl = this.playlists.get(id);
    if (!pl) {
      pl = { queue: [], hold: null };
      this.playlists.set(id, pl);
    }
    return pl;
  }

  private isIdleSource(source: AudioSource | undefined): boolean {
    return source === undefined || (source.kind === 'shell' && source.command.trim() === '');
  }

  /**
   * Advance to the next queued track (or hold loop) when a playback ends.
   * Returns true if a new source was started (so the caller must not auto-leave).
   */
  private async advancePlaylist(id: bigint): Promise<boolean> {
    const ended = this.playing.get(id);
    const upcoming = () => {
      const source = this.calls.get(id)?.source;
      const loop = this.playbackControls.get(id)?.loop ?? 'off';
      return { pl: this.playlists.get(id), repeat: source && !this.isIdleSource(source) && loop !== 'off' ? { source, loop } : null };
    };
    const first = upcoming();
    if (ended && (first.repeat || (first.pl?.hold && first.pl.queue.length === 0))) {
      const wait = ended.startedAt + MIN_REPEAT_INTERVAL_MS - Date.now();
      if (wait > 0) {
        await sleep(wait);
        if (!this.calls.has(id)) {return false;}
        if (this.playing.get(id) !== ended) {return true;} // another source was started meanwhile
      }
    }

    // A track that cannot start must not stop the ones behind it.
    const start = async (source: AudioSource): Promise<boolean> => {
      const before = this.playing.get(id);
      try {
        await this.setSource(id, source);
        return true;
      } catch (error) {
        this.opts.logger?.error('[tgcalls-js] skipping a track that failed to start:', error);
        return this.playing.get(id) !== before; // it plays; only a later step such as saving state failed
      }
    };
    const { pl, repeat } = upcoming();
    if (repeat?.loop === 'one' && await start(repeat.source)) {return true;}
    const queue = repeat?.loop === 'all' ? this.ensurePlaylist(id).queue : pl?.queue;
    if (repeat?.loop === 'all') {queue!.push(repeat.source);}
    while (queue?.length && this.calls.has(id)) {
      if (await start(queue.shift()!)) {return true;}
    }
    return Boolean(pl?.hold && this.calls.has(id) && await start(pl.hold));
  }

  // ------------------------------------------------------------- recording

  /**
   * Record incoming call audio to `path` (container inferred from the extension,
   * e.g. .wav / .mp3 / .opus). ntgcalls mixes all remote speakers and encodes the
   * file itself where it can; other formats go through ffmpeg (see
   * `RecordOptions.native`). Requires an active call. One recording
   * per chat; calling again replaces it. Stop with stopRecording().
   */
  async startRecording(chat: ChatRef, target: string | FolderRecordingTarget, options: RecordOptions = {}): Promise<RecordingInfo> {
    const id = await this.resolveChatId(chat);
    return this.recordingOperation(id, async () => {
      const active = this.calls.get(id);
      if (!active) throw new Error(`No active call in chat ${id}`);
      if (typeof target !== 'string') {
        const adapter = this.adapter as MTProtoAdapter & Partial<import('./group-participants.js').GroupParticipantPort>;
        if (!adapter.getParticipants) throw new Error('This adapter does not support per-participant recording');
        const mode = await this.ntg.getConnectionMode(this.nativeGroupId(id));
        if (mode === ConnectionMode.RTMP) throw new Error('Per-participant recording unavailable for unified RTMP media');
        requireMediaExecutable(this.opts.ffprobePath ?? 'ffprobe', 'ffprobe');
        if (target.video) requireMediaExecutable(this.opts.ffmpegPath ?? 'ffmpeg', 'ffmpeg');
        await this.stopRecordingInner(id);
        const participants = await this.ensureParticipants(id, active.call);
        const recorder = new FolderRecorder({
          handle: this.nativeGroupId(id), dir: target.dir, video: target.video, registry: participants.registry,
          native: this.ntg, sampleRate: target.sampleRate, channels: target.channels,
          ffmpegPath: this.opts.ffmpegPath, ffprobePath: this.opts.ffprobePath,
          connectionMode: mode === ConnectionMode.STREAM ? 'STREAM' : 'RTC',
          lookupUnknown: (sources, signal) => participants.lookup(sources, signal),
          subscribeFrames: (consumer) => this.nativeEvents.on('frames', (handle, frameMode, device, frames) => {
            if (this.folderRecorders.get(id) === recorder && handle === this.nativeGroupId(id)) consumer(handle, frameMode, device, frames);
          }),
          onStopped: (info) => this.emit('recordingStopped', id, info),
          onError: (error) => this.emit('recordingError', id, error),
          onDiagnostic: (diagnostic) => this.opts.logger?.error('[tgcalls-js] folder recording:', id, diagnostic),
        });
        this.folderRecorders.set(id, recorder);
        try { await recorder.start(); }
        catch (error) { this.folderRecorders.delete(id); throw error; }
        const info: RecordingInfo = { path: recorder.path, dir: recorder.path, mode: 'folder', video: target.video,
          sampleRate: recorder.sampleRate, channels: recorder.channels, startedAt: recorder.startedAt };
        this.recordings.set(id, info);
        await this.persistGroup(id);
        return info;
      }
      const sampleRate = options.sampleRate ?? 48000, channels = options.channels ?? 1;
      const ffmpegPath = this.opts.ffmpegPath ?? 'ffmpeg';
      const nativeMicrophone = options.native === false ? undefined : nativeRecordingDescription(target, sampleRate, channels, ffmpegPath);
      const microphone = nativeMicrophone ?? recordingDescription(target, sampleRate, channels, ffmpegPath);
      await this.stopRecordingInner(id);
      // Without this, a native file sink that replaces a frame or shell sink records silence.
      if (nativeMicrophone) {await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.PLAYBACK, {});}
      await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.PLAYBACK, { microphone });
      const info: RecordingInfo = { path: target, mode: 'mixed', sampleRate, channels, startedAt: Date.now() };
      this.recordings.set(id, info);
      await this.persistGroup(id);
      return info;
    });
  }

  private recordingOperation<T>(id: bigint, work: () => Promise<T>): Promise<T> {
    const previous = this.recordingOperations.get(id) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(work);
    this.recordingOperations.set(id, result);
    void result.finally(() => { if (this.recordingOperations.get(id) === result) this.recordingOperations.delete(id); }).catch(() => {});
    return result;
  }

  /** Serialize per-chat RTMP publisher replacement/close so no ffmpeg is orphaned. */
  private publisherOperation<T>(id: bigint, work: () => Promise<T>): Promise<T> {
    this.publisherOps ??= new Map();
    const ops = this.publisherOps;
    const previous = ops.get(id) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(work);
    ops.set(id, result);
    void result.finally(() => { if (ops.get(id) === result) ops.delete(id); }).catch(() => {});
    return result;
  }

  private async stopRecordingInner(id: bigint, reason = 'stop'): Promise<string | null> {
    const info = this.recordings.get(id), folder = this.folderRecorders.get(id);
    if (!info && !folder) return null;
    try {
      if (folder) await folder.stop(reason);
      else await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.PLAYBACK, {});
    } finally {
      this.folderRecorders.delete(id);
      this.recordings.delete(id);
    }
    return info?.path ?? folder!.path;
  }

  /** Drain and finalize the active folder recorder before returning its directory. */
  async stopRecording(chat: ChatRef): Promise<string | null> {
    const id = await this.resolveChatId(chat);
    return this.recordingOperation(id, async () => {
      const target = await this.stopRecordingInner(id);
      // Give PLAYBACK back to the frame subscribers the recording displaced.
      if (target !== null && this.calls.has(id) && this.groupPlayback.has(id)) {
        await this.applyGroupSinks(id, {}).catch((error) => this.opts.logger?.error('[tgcalls-js] restoring frame sinks failed:', error));
      }
      await this.persistGroup(id);
      return target;
    });
  }

  private async ensureParticipants(id: bigint, call: unknown): Promise<GroupParticipantController> {
    const current = this.groupParticipants.get(id);
    if (current) { await current.refresh(); return current; }
    const adapter = this.adapter as MTProtoAdapter & Partial<import('./group-participants.js').GroupParticipantPort>;
    if (!adapter.getParticipants) throw new Error('This adapter does not provide group participants');
    this.installUpdateHandler();
    const controller = new GroupParticipantController({
      call, adapter: { getParticipants: (input, options) => adapter.getParticipants!(input, options) },
      onError: (error) => this.opts.logger?.error('[tgcalls-js] participant refresh failed:', error),
      onChange: (change) => {
        for (const source of change.sourceChanges) this.emit('remoteSourceChange', id, {
          ssrc: source.ssrc, peer: source.peer, endpoint: source.endpoint, origin: 'mtproto',
          state: source.state === 'active' ? StreamStatus.ACTIVE : source.state === 'paused' ? StreamStatus.PAUSED : StreamStatus.IDLING,
          device: source.device === 'microphone' ? StreamDevice.MICROPHONE : source.device === 'camera' ? StreamDevice.CAMERA : StreamDevice.SCREEN,
        });
      },
    });
    this.groupParticipants.set(id, controller);
    try { await controller.refresh(); return controller; }
    catch (error) { controller.close(); this.groupParticipants.delete(id); throw error; }
  }

  private async handleGroupUpdate(value: unknown): Promise<void> {
    const update = value as any;
    if (Array.isArray(update?.updates)) { for (const item of update.updates) await this.handleGroupUpdate(item); return; }
    if (update?.update) { await this.handleGroupUpdate(update.update); return; }
    const kind = String(update?.className ?? update?._ ?? '').toLowerCase();
    if (this.conferenceController) {
      await this.conferenceController.onServerUpdates(update);
      if (kind === 'updategroupcallencryptedmessage') {
        for (const handle of this.conferenceController.getHandles()) if (handle.callId === asBigInt0(update.call?.id))
          await this.conferenceController.onEncryptedMessage(handle.nativeId, update);
      }
    }
    if (kind !== 'updategroupcallparticipants') return;
    const adapter = this.adapter as MTProtoAdapter & { normalizeParticipants?: (raw: unknown[]) => ParticipantInfo[] };
    if (!adapter.normalizeParticipants) return;
    const participants = adapter.normalizeParticipants(update.participants ?? []);
    if (this.conferenceController) for (const handle of this.conferenceController.getHandles()) {
      if (handle.callId === asBigInt0(update.call?.id)) await this.conferenceController.onParticipantsUpdate(handle.nativeId, { participants, version: update.version });
    }
    for (const [id, controller] of this.groupParticipants) {
      const call = this.calls.get(id)?.call as { id?: unknown } | undefined;
      if (call && asBigInt0(call.id) === asBigInt0(update.call?.id)) controller.update(participants, update.version);
    }
  }

  /** The active recording for this chat, or null. Sync (resolved aliases only). */
  getRecording(chat: ChatRef): RecordingInfo | null {
    const id = this.cachedChatId(chat);
    if (id === undefined) {return null;}
    return this.recordings.get(id) ?? null;
  }

  /** Whether a recording is active in this chat. Sync (resolved aliases only). */
  isRecording(chat: ChatRef): boolean {
    return this.getRecording(chat) !== null;
  }

  private conferences(): ConferenceController {
    if (this.conferenceController) return this.conferenceController;
    const adapter = this.adapter as MTProtoAdapter & Partial<ConferenceAdapter>;
    const required = ['getSelfInfo', 'getConferenceInfo', 'createConference', 'joinConference', 'getChainBlocks',
      'sendConferenceBroadcast', 'getParticipants', 'inviteConferenceParticipant', 'leaveConference'] as const;
    for (const method of required) if (typeof adapter[method] !== 'function') throw new Error(`Conference adapter capability missing: ${method}`);
    const ntgAny = this.ntg as any;
    const native: NativeConferencePort = {
      createP2pCall: (id) => this.ntg.createP2pCall(id),
      initConference: (id, user, last) => this.ntg.initConference(id, user, last as unknown as Buffer),
      applyBlocks: (id, subchain, offset, blocks, poll) => this.ntg.applyBlocks(id, subchain, offset, blocks as unknown as Buffer[], poll),
      finishSubchainRequest: (id, subchain) => this.ntg.finishSubchainRequest(id, subchain),
      connect: (id, params, screen) => this.ntg.connect(id, params, screen),
      stop: (id) => this.ntg.stop(id),
      mute: (id) => this.ntg.mute(id),
      unmute: (id) => this.ntg.unmute(id),
      updateAudioSsrcMappings: (id, values) => this.ntg.updateAudioSsrcMappings(id, values),
      addIncomingVideo: (id, user, endpoint, groups) => this.ntg.addIncomingVideo(id, user, endpoint, groups),
      removeIncomingVideo: (id, endpoint) => this.ntg.removeIncomingVideo(id, endpoint),
      getEmojisFingerprint: (id) => this.ntg.getEmojisFingerprint(id),
      ...(typeof ntgAny.encryptMessage === 'function'
        ? { encryptMessage: (id: bigint, data: number[]) => ntgAny.encryptMessage(id, data) }
        : {}),
      ...(typeof ntgAny.decryptMessage === 'function'
        ? { decryptMessage: (id: bigint, userId: bigint, data: number[]) => ntgAny.decryptMessage(id, userId, data) }
        : {}),
      ...(typeof ntgAny.createRemoveBlock === 'function'
        ? { createRemoveBlock: (id: bigint, userIds: bigint[]) => ntgAny.createRemoveBlock(id, userIds) }
        : {}),
      ...(typeof ntgAny.getE2eParticipants === 'function'
        ? { getE2eParticipants: (id: bigint) => ntgAny.getE2eParticipants(id) }
        : {}),
    };
    const controller = new ConferenceController({ native, adapter: adapter as ConferenceAdapter,
      allocateNativeId: () => this.allocateFeatureId(),
      releaseNativeId: (nativeId) => this.releaseFeatureId(nativeId),
      onMessage: (event) => this.emit('conferenceMessage', event),
      onE2eParticipants: (event) => this.emit('conferenceParticipants', event),
      onError: (error) => this.emit('conferenceError', error) });
    this.conferenceController = controller;
    this.nativeEvents.on('outboundBlock', (id, bytes) => controller.onOutboundBlock(id, bytes));
    this.nativeEvents.on('subchainRequest', (id, request) => controller.onSubchainRequest(id, request));
    this.nativeEvents.on('requestParticipants', (id, request) => controller.onRequestParticipants(id, request));
    this.nativeEvents.on('updateEmojis', (id, emojis) => controller.onUpdateEmojis(id, emojis));
    if (typeof ntgAny.onE2eFailure === 'function') {this.nativeEvents.on('e2eFailure', (id) => controller.onE2eFailure(id));}
    if (typeof ntgAny.onE2eParticipants === 'function') {
      this.nativeEvents.on('e2eParticipants', (id, participants) => controller.onE2eParticipants(id, participants));
    }
    // Conference sessions must self-clean on native failure even when no public
    // connectionChange listener exists: wire a dedicated native subscription.
    this.nativeEvents.on('connectionChange', (nativeId, info) => {
      if (!isTerminalConnectionState(info.state)) {return;}
      const handle = controller.getHandles().find((h) => h.nativeId === nativeId);
      if (handle) {
        void controller.leaveConference(handle).then(() => this.emit('connectionChange', nativeId, info.state));
      }
    });
    this.installUpdateHandler();
    return controller;
  }

  private conferenceOptions(
    options: ConferenceOptions & { source?: AudioSource; video?: VideoOptions },
    playback: MediaDescription,
  ): ConferenceOptions {
    return { ...options, muted: options.muted ?? !options.source, videoStopped: options.videoStopped ?? !options.video,
      prepareCapture: async (id, signal) => {
        signal.throwIfAborted();
        const media: MediaDescription = {};
        if (options.source) {
          const mic = await playbackAudioDescription(options.source, this.opts, undefined, Boolean(options.video));
          signal.throwIfAborted();
          if (mic) {media.microphone = mic;}
        }
        if (options.source?.kind === 'device' && (options.source.camera !== undefined || options.video)) {
          media.camera = deviceVideoDescription('camera', options.source.camera, options.video ?? {});
        } else if (options.video && options.source && options.source.kind !== 'shell' && options.source.kind !== 'external' && options.source.kind !== 'device') {
          const input = options.source.kind === 'file' ? options.source.path : options.source.url;
          const probed = await probeVideo(input, this.opts, options.video);
          media.camera = videoDescription(options.source, { ...options.video, ...probed }, this.opts);
        }
        await this.ntg.setStreamSources(id, StreamMode.CAPTURE, media);
        if (Object.keys(playback).length) await this.ntg.setStreamSources(id, StreamMode.PLAYBACK, { ...playback });
        if (options.prepareCapture) await options.prepareCapture(id, signal);
      },
    };
  }

  /** Experimental native conference core; inspect capabilities before relying on security extras. */
  async createConference(options: ConferenceOptions & { source?: AudioSource; video?: VideoOptions } = {}): Promise<ConferenceHandle> {
    const playback: MediaDescription = {};
    const handle = await this.conferences().createConference(this.conferenceOptions(options, playback));
    this.conferencePlayback.set(handle, playback);
    return handle;
  }
  async joinConference(ref: ConferenceRef, options: ConferenceOptions & { source?: AudioSource; video?: VideoOptions } = {}): Promise<ConferenceHandle> {
    const playback: MediaDescription = {};
    const handle = await this.conferences().joinConference(ref, this.conferenceOptions(options, playback));
    this.conferencePlayback.set(handle, playback);
    return handle;
  }
  getConferenceCapabilities(): ReturnType<ConferenceController['getCapabilities']> { return this.conferences().getCapabilities(); }
  activeConferences(): ConferenceHandle[] { return this.conferenceController?.getHandles() ?? []; }
  exportConferenceInvite(handle: ConferenceHandle): Promise<string> { return this.conferences().exportConferenceInvite(handle); }
  inviteConferenceParticipants(handle: ConferenceHandle, users: ChatRef[], options: { video?: boolean } = {}): Promise<void> {
    return this.conferences().inviteConferenceParticipants(handle, users, options);
  }
  leaveConference(handle: ConferenceHandle): Promise<void> { return this.conferences().leaveConference(handle); }
  removeConferenceParticipants(handle: ConferenceHandle, users: ChatRef[], options: { kick?: boolean; onlyLeft?: boolean } = {}): Promise<ConferenceRemovalReceipt> {
    return this.conferences().removeConferenceParticipants(handle, users, options);
  }
  getE2eParticipants(handle: ConferenceHandle): Promise<bigint[]> { return this.conferences().getE2eParticipants(handle); }
  sendConferenceMessage(handle: ConferenceHandle, message: ConferenceMessageInput): Promise<ConferenceMessageReceipt> { return this.conferences().sendConferenceMessage(handle, message); }
  rekeyConference(handle: ConferenceHandle): Promise<never> { return this.conferences().rekeyConference(handle); }

  // ------------------------------------------------------------- P2P calls

  /** Check the latest user/profile flags without starting or ringing a call. */
  async getCallDenialReason(user: ChatRef, options: CallCheckOptions = {}): Promise<CallDenialReason | null> {
    return await checkCall(this.adapter, user, options);
  }

  /** True when the latest profile flags allow this call; not a server-side guarantee. */
  async canRequestCall(user: ChatRef, options: CallCheckOptions = {}): Promise<boolean> {
    return await this.getCallDenialReason(user, options) === null;
  }

  /**
   * Listen for incoming 1-on-1 voice calls and answer them, streaming `source`.
   * Requires a GramJS/teleproto client (P2P signaling). One listener per client;
   * calling again replaces it. Stop with stopListeningCalls().
   */
  async listenCalls(options: ListenCallsOptions): Promise<void> {
    this.wireNative();
    if (this.callManager) {await this.callManager.stop();}
    const mgr = new P2PCallManager(this.ntg, this.adapter, {
      logger: this.opts.logger, nativeFilePlayback: this.opts.nativeFilePlayback, ffmpegPath: this.opts.ffmpegPath, ffprobePath: this.opts.ffprobePath, ...options,
    }, (peerId, state) => { void this.emit('connectionChange', peerId, state); }, this.nativeEvents, (peerId, info) => {
      this.emit('recordingStopped', peerId, { ...info, peer: { kind: 'user', id: peerId } });
      if (info.status === 'failed' && info.error) {this.emit('recordingError', peerId, info.error);}
    });
    mgr.start();
    this.callManager = mgr;
  }

  /** Stop answering incoming P2P calls and hang up any active ones. */
  async stopListeningCalls(): Promise<void> {
    if (this.callManager) {await this.callManager.stop(); this.callManager = null;}
  }

  /**
   * Place an outgoing 1-on-1 call and stream `source` into it once the callee
   * answers. Requires `listenCalls()` first — it installs the P2P call handler
   * that drives the accept/confirm steps. Returns the Telegram call id.
   */
  async callUser(userId: ChatRef, options: OutgoingCallOptions = {}): Promise<bigint> {
    if (!this.callManager) {
      throw new Error('callUser needs an active call manager — call listenCalls({ source }) first.');
    }
    return await this.callManager.call(await this.resolveChatId(userId), options);
  }

  /** Peer user ids of active incoming P2P calls. */
  activeCallPeers(): bigint[] {
    return this.callManager?.activePeers() ?? [];
  }

  // ------------------------------------------------ external frame bridge

  private async resolveExternalTarget(chat: ChatRef | ConferenceHandle): Promise<{ publicId: bigint; nativeId: bigint }> {
    if (typeof chat === 'object') {
      return { publicId: chat.nativeId, nativeId: chat.nativeId };
    }
    const id = await this.resolveChatId(chat);
    return { publicId: id, nativeId: this.nativeGroupId(id) };
  }

  /**
   * Add sinks to a PLAYBACK description. `setStreamSources` replaces the whole
   * description, so audio and video subscriptions must be sent together.
   */
  private mergeSinks(playback: MediaDescription, sinks: MediaDescription): MediaDescription {
    const microphone = playback.microphone;
    Object.assign(playback, sinks);
    // Keep the first frame format: earlier subscribers decode frames with it.
    if (microphone?.mediaSource === MediaSource.EXTERNAL && sinks.microphone?.mediaSource === MediaSource.EXTERNAL) {
      playback.microphone = microphone;
    }
    return playback;
  }

  /** Set sinks on a group call, or keep them for later while a recorder owns PLAYBACK. */
  private configureGroupSinks(publicId: bigint, sinks: MediaDescription): Promise<MediaDescription | undefined> {
    return this.recordingOperation(publicId, async () => {
      if (!this.calls.has(publicId)) {return undefined;}
      return this.applyGroupSinks(publicId, sinks);
    });
  }

  /** Must run inside recordingOperation(). */
  private async applyGroupSinks(id: bigint, sinks: MediaDescription): Promise<MediaDescription> {
    const playback = this.mergeSinks(this.groupPlayback.get(id) ?? {}, sinks);
    playback.microphone ??= { mediaSource: MediaSource.EXTERNAL, sampleRate: 48000, channelCount: 1, input: '', keepOpen: true, format: Format.PCM };
    this.groupPlayback.set(id, playback);
    if (!this.recordings.has(id) && !this.folderRecorders.has(id)) {
      await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.PLAYBACK, { ...playback });
    }
    return playback;
  }

  /** Add sinks to an active conference. */
  private async addConferenceSinks(handle: ConferenceHandle, sinks: MediaDescription): Promise<MediaDescription | undefined> {
    const playback = this.conferencePlayback.get(handle);
    if (!playback || !this.activeConferences().includes(handle)) {return undefined;}
    this.mergeSinks(playback, sinks);
    await this.ntg.setStreamSources(handle.nativeId, StreamMode.PLAYBACK, { ...playback });
    return playback;
  }

  private getOrCreatePacedQueue(nativeId: bigint): PacedAudioQueue {
    let q = this.pacedAudioQueues.get(nativeId);
    if (!q) {
      q = new PacedAudioQueue(this.ntg, nativeId);
      this.pacedAudioQueues.set(nativeId, q);
    }
    return q;
  }

  /**
   * Push signed 16-bit little-endian PCM bytes into an active EXTERNAL capture
   * stream (group call, P2P call, or conference). Automatically chunks larger
   * buffers into 10ms WebRTC frames unless `chunk10ms: false` is passed, and
   * resamples when `inputSampleRate` / `inputChannels` differs from the call's
   * capture format. Pass `paced: true` to queue frames for barge-in via `interruptAudio()`.
   */
  async pushAudioFrame(
    chat: ChatRef | ConferenceHandle,
    pcm: Uint8Array,
    options: PushAudioOptions = {},
  ): Promise<void> {
    const { nativeId } = await this.resolveExternalTarget(chat);
    const queue = options.paced ? this.getOrCreatePacedQueue(nativeId) : undefined;
    await pushExternalAudioFrame(this.ntg, nativeId, pcm, options, queue);
  }

  /**
   * Immediately drop any queued, unplayed outbound audio frames for `chat`
   * (barge-in interruption when a user starts speaking while Voice AI is talking).
   */
  async interruptAudio(chat: ChatRef | ConferenceHandle): Promise<InterruptAudioResult> {
    const { nativeId } = await this.resolveExternalTarget(chat);
    const queue = this.pacedAudioQueues.get(nativeId);
    return queue ? queue.interrupt() : { droppedFrames: 0, droppedBytes: 0 };
  }

  /**
   * Push a raw planar YUV420p (I420) video frame into an active EXTERNAL camera
   * or screen capture stream (group call, P2P call, or conference).
   */
  async pushVideoFrame(
    chat: ChatRef | ConferenceHandle,
    i420: Uint8Array,
    options: PushVideoOptions,
  ): Promise<void> {
    const { nativeId } = await this.resolveExternalTarget(chat);
    await pushExternalVideoFrame(this.ntg, nativeId, i420, options);
  }

  /**
   * Subscribe to incoming decoded PCM audio frames for a group call, P2P call,
   * or conference. For active conferences, and group calls without an active
   * recording, ensures PLAYBACK microphone is configured as `MediaSource.EXTERNAL` automatically.
   * Supports automatic resampling via `targetSampleRate` / `targetChannels`.
   * Returns an unsubscribe function.
   */
  async onAudioFrame(
    chat: ChatRef | ConferenceHandle,
    handler: (frame: ExternalAudioFrame) => void | Promise<void>,
    options: ExternalAudioSinkOptions = {},
  ): Promise<() => void> {
    const { publicId } = await this.resolveExternalTarget(chat);
    let sampleRate = options.sampleRate ?? 48000;
    let channels = options.channels ?? 1;
    const targetSampleRate = options.targetSampleRate ?? sampleRate;
    const targetChannels = options.targetChannels ?? channels;
    if (!Number.isInteger(sampleRate) || sampleRate <= 0 || !Number.isInteger(targetSampleRate) || targetSampleRate <= 0) {
      throw new Error('sampleRate must be a positive integer');
    }
    if ((channels !== 1 && channels !== 2) || (targetChannels !== 1 && targetChannels !== 2)) {
      throw new Error('channels must be 1 or 2');
    }
    const sinks: MediaDescription = {
      microphone: { mediaSource: MediaSource.EXTERNAL, sampleRate, channelCount: channels, input: '', keepOpen: true, format: Format.PCM },
    };
    let playback: MediaDescription | undefined;
    if (typeof chat === 'object') {
      playback = await this.addConferenceSinks(chat, sinks);
    } else if (this.calls.has(publicId) && !this.viewers.has(publicId)) {
      playback = await this.configureGroupSinks(publicId, sinks);
    }
    if (playback?.microphone) {
      sampleRate = playback.microphone.sampleRate;
      channels = playback.microphone.channelCount as 1 | 2;
    }
    return this.nativeEvents.on('frames', (frameChatId, mode, device, frames) => {
      // The native id changes when a conference recovers or a stream viewer rejoins, so read it per event.
      if (frameChatId !== (typeof chat === 'object' ? chat.nativeId : this.nativeGroupId(publicId)) || mode !== StreamMode.PLAYBACK || device !== StreamDevice.MICROPHONE) {
        return;
      }
      const registry = this.groupParticipants.get(publicId)?.registry;
      const items = normalizeIncomingAudioFrames(
        frames,
        (ssrc) => registry?.lookup(ssrc, 'microphone')?.peer,
        { sampleRate, channels, targetSampleRate, targetChannels },
      );
      for (const item of items) {
        this.fireAndForget(() => handler(item));
      }
    });
  }

  /**
   * Subscribe to per-SSRC Voice Activity Detection (`speechStart` / `speechEnd`)
   * computed from incoming PCM audio frames. Pass `autoInterrupt: true` to
   * automatically trigger `interruptAudio(chat)` (barge-in) on `speechStart`.
   */
  async onVoiceActivity(
    chat: ChatRef | ConferenceHandle,
    handler: (event: VoiceActivityEvent) => void | Promise<void>,
    options: VoiceActivityOptions = {},
  ): Promise<() => void> {
    const threshold = options.thresholdRms ?? 0.015;
    const minSpeech = options.speechFrames ?? 3;
    const minSilence = options.silenceFrames ?? 15;
    interface SpeakerState { speaking: boolean; speechCount: number; silenceCount: number; timer?: ReturnType<typeof setTimeout> }
    const states = new Map<number, SpeakerState>();
    // A speaker who mutes or leaves sends no silent frames: end the speech when frames stop.
    const frameGapMs = Math.max(300, minSilence * 10);
    const watchForGap = (st: SpeakerState, frame: ExternalAudioFrame): void => {
      clearTimeout(st.timer);
      st.timer = setTimeout(() => {
        st.speaking = false;
        st.speechCount = 0;
        this.fireAndForget(() => handler({
          type: 'speechEnd',
          ssrc: frame.ssrc,
          rms: 0,
          timestampMs: frame.timestampMs + BigInt(frameGapMs),
          ...(frame.peer ? { peer: frame.peer } : {}),
        }));
      }, frameGapMs);
      st.timer.unref?.();
    };

    const unsubscribe = await this.onAudioFrame(
      chat,
      (frame) => {
        let st = states.get(frame.ssrc);
        if (!st) {
          st = { speaking: false, speechCount: 0, silenceCount: 0 };
          states.set(frame.ssrc, st);
        }
        if (frame.rms >= threshold) {
          st.speechCount++;
          st.silenceCount = 0;
          if (!st.speaking && st.speechCount >= minSpeech) {
            st.speaking = true;
            if (options.autoInterrupt) {
              void this.interruptAudio(chat).catch(() => {});
            }
            this.fireAndForget(() => handler({
              type: 'speechStart',
              ssrc: frame.ssrc,
              rms: frame.rms,
              timestampMs: frame.timestampMs,
              ...(frame.peer ? { peer: frame.peer } : {}),
            }));
          }
        } else {
          st.silenceCount++;
          st.speechCount = 0;
          if (st.speaking && st.silenceCount >= minSilence) {
            st.speaking = false;
            clearTimeout(st.timer);
            this.fireAndForget(() => handler({
              type: 'speechEnd',
              ssrc: frame.ssrc,
              rms: frame.rms,
              timestampMs: frame.timestampMs,
              ...(frame.peer ? { peer: frame.peer } : {}),
            }));
          }
        }
        if (st.speaking) {watchForGap(st, frame);}
      },
      options,
    );
    return () => {
      unsubscribe();
      for (const st of states.values()) {clearTimeout(st.timer);}
      states.clear();
    };
  }

  /**
   * Subscribe to incoming decoded YUV420p (I420) video frames (`camera` and/or `screen`)
   * for a group call, P2P call, or conference. Returns an unsubscribe function.
   */
  async onVideoFrame(
    chat: ChatRef | ConferenceHandle,
    handler: (frame: ExternalVideoFrame) => void | Promise<void>,
    options: ExternalVideoSinkOptions = {},
  ): Promise<() => void> {
    const { publicId } = await this.resolveExternalTarget(chat);
    const targetDevice = options.device ?? 'both';
    const width = options.width ?? 1280;
    const height = options.height ?? 720;
    const fps = options.fps ?? 25;

    if (this.calls.has(publicId) && !this.viewers.has(publicId)) {
      const desc: MediaDescription = {};
      if (targetDevice === 'camera' || targetDevice === 'both') {
        desc.camera = { mediaSource: MediaSource.EXTERNAL, width, height, fps, input: '', keepOpen: true, format: Format.I420 };
      }
      if (targetDevice === 'screen' || targetDevice === 'both') {
        desc.screen = { mediaSource: MediaSource.EXTERNAL, width, height, fps, input: '', keepOpen: true, format: Format.I420 };
      }
      await this.configureGroupSinks(publicId, desc);
    } else if (typeof chat === 'object') {
      const video = { mediaSource: MediaSource.EXTERNAL, width, height, fps, input: '', keepOpen: true, format: Format.I420 };
      await this.addConferenceSinks(chat, {
        ...(targetDevice !== 'screen' ? { camera: { ...video } } : {}),
        ...(targetDevice !== 'camera' ? { screen: { ...video } } : {}),
      });
    }

    return this.nativeEvents.on('frames', (frameChatId, mode, device, frames) => {
      if (frameChatId !== (typeof chat === 'object' ? chat.nativeId : this.nativeGroupId(publicId)) || mode !== StreamMode.PLAYBACK) {return;}
      const isCamera = device === StreamDevice.CAMERA;
      const isScreen = device === StreamDevice.SCREEN;
      if (!isCamera && !isScreen) {return;}
      const devName: 'camera' | 'screen' = isCamera ? 'camera' : 'screen';
      if (targetDevice !== 'both' && targetDevice !== devName) {return;}
      const registry = this.groupParticipants.get(publicId)?.registry;
      const items = normalizeIncomingVideoFrames(
        devName,
        frames,
        (ssrc, d) => registry?.lookup(ssrc, d)?.peer,
      );
      for (const item of items) {
        this.fireAndForget(() => handler(item));
      }
    });
  }

  /**
   * Connect an active call (`group`, `P2P peerId`, or `ConferenceHandle`) directly
   * to Google's Gemini Multimodal Live API (`BidiGenerateContent` WebSocket).
   */
  async connectGeminiLive(
    chat: ChatRef | ConferenceHandle,
    options: GeminiLiveOptions,
  ): Promise<GeminiLiveSession> {
    const session = new GeminiLiveSession(this, chat, options);
    return await session.start();
  }

  /**
   * Start screen/video presentation (screen share channel) for an active call.
   * `source` must be file/url (ffmpeg-readable). RTC connection required —
   * not available in STREAM/RTMP connection modes.
   */
  async startPresentation(chatId: ChatRef, source: Exclude<AudioSource, { kind: 'shell' | 'external' }>, video: VideoOptions = {}): Promise<void> {
    const id = await this.resolveChatId(chatId);
    if (!this.calls.has(id)) {
      throw new Error(`No active call in chat ${id}`);
    }
    // 1) native presentation join params — the returned payload goes in the
    //    JoinGroupCallPresentation request itself.
    const params = await this.ntg.initPresentation(this.nativeGroupId(id));
    const active = this.calls.get(id);
    let screenDesc: unknown;
    if (source.kind === 'device') {
      screenDesc = deviceVideoDescription('screen', source.screen, video);
    } else {
      const srcPath = source.kind === 'file' ? source.path : source.url;
      const probed = await probeVideo(srcPath, this.opts, video);
      const videoOpts: VideoOptions = {
        ...probed,
        ...video,
        width: probed.width,
        height: probed.height,
        fps: probed.fps,
      };
      screenDesc = videoDescription(source, videoOpts, this.opts);
    }
    // Idle calls (joinIdle) carry an empty shell source: don't start it as audio.
    const hasAudio = active?.source !== undefined
      && !(active.source.kind === 'shell' && active.source.command === '');
    const presMic = hasAudio && active ? audioDescription(active.source, this.opts) : undefined;
    // Camera and screen can't be mixed in ntgcalls, so the screen replaces the
    // camera. Audio is re-sent so it restarts in sync with the screen video.
    await this.ntg.setStreamSources(this.nativeGroupId(id), StreamMode.CAPTURE, {
      ...(presMic ? { microphone: presMic } : {}),
      screen: screenDesc,
    } as never);
    this.ended.delete(id);
    this.playing.set(id, { startSec: 0, rate: 1, startedAt: Date.now() });
    // 3) MTProto presentation join; connect on the presentation channel
    const connParams = await this.joinPresentationCall(this.calls.get(id)?.call, params);
    await this.ntg.connect(this.nativeGroupId(id), connParams, true);
    this.videoState.set(id, { device: 'screen', target: video });
    if (active) {
      active.presentationActive = true;
      active.videoActive = false;
    }
  }

  /** Stop the presentation channel (screen share off, main call stays). */
  async stopPresentation(chatId: ChatRef): Promise<void> {
    const id = await this.resolveChatId(chatId);
    if (!this.calls.has(id)) {
      throw new Error(`No active call in chat ${id}`);
    }
    try {
      await this.ntg.stopPresentation(this.nativeGroupId(id));
    } catch { /* may not be active */ }
    try {
      await this.adapter.leavePresentationCall(this.calls.get(id)?.call);
    } catch { /* best-effort */ }
    this.videoState.delete(id);
    this.ended.delete(id);
    const active = this.calls.get(id);
    if (active) {active.presentationActive = false;}
  }

  // -------------------------------------------------------------- internals

  private broadcastWired = false;
  private wireBroadcast(): void {
    if (this.broadcastWired) return;
    this.broadcastWired = true;
    this.nativeEvents.on('requestBroadcastPart', (nativeId, request) => {
      for (const viewer of this.viewers.values()) if (viewer.nativeId === nativeId) return viewer.controller?.requestPart(request);
    });
    this.nativeEvents.on('requestBroadcastTimestamp', (nativeId) => {
      for (const viewer of this.viewers.values()) if (viewer.nativeId === nativeId) return viewer.controller?.requestTimestamp();
    });
  }

  private wireNative(): void {
    if (this.nativeWired) {return;}
    this.nativeWired = true;

    this.nativeEvents.on('streamEnd', (nativeId: bigint, type: StreamType) => {
      if (this.featureNativeIds.has(nativeId) && this.publicGroupId(nativeId) === nativeId) return;
      return this.handleStreamEnd(this.publicGroupId(nativeId), type);
    });

    this.nativeEvents.on('connectionChange', (nativeId: bigint, info: { state: ConnectionState }) => {
      if (this.featureNativeIds.has(nativeId)) {
        const conference = this.conferenceController?.getHandles().find((handle) => handle.nativeId === nativeId);
        if (conference) {
          if (isTerminalConnectionState(info.state))
            return this.conferenceController!.leaveConference(conference).then(() => this.emit('connectionChange', nativeId, info.state));
          this.emit('connectionChange', nativeId, info.state); return;
        }
        if (this.publicGroupId(nativeId) === nativeId) return;
      }
      return this.handleNativeConnectionChange(this.publicGroupId(nativeId), info);
    });

    // Native source events currently originate in P2P; groups use MTProto participants.
    if (typeof this.ntg.onRemoteSourceChange === 'function') {
      this.nativeEvents.on('remoteSourceChange', (chatId: bigint, source: RemoteSourceInfo) => {
        this.emit('remoteSourceChange', chatId, source);
      });
    }
  }

  private async handleStreamEnd(chatId: bigint, type: StreamType): Promise<void> {
    // ntgcalls fires once per stream type. Audio-only: react to AUDIO.
    // With a video channel: wait until BOTH audio and video have ended, so
    // a single playback doesn't emit streamEnd twice or auto-leave early.
    const seen = this.ended.get(chatId) ?? new Set<StreamType>();
    seen.add(type);
    this.ended.set(chatId, seen);
    const done = this.videoState.has(chatId)
      ? seen.has(StreamType.AUDIO) && seen.has(StreamType.VIDEO)
      : type === StreamType.AUDIO;
    if (!done) {return;}
    this.ended.delete(chatId);

    // Capture the track that just ended BEFORE the playlist advances: the
    // streamEnd event must describe it, not the next track.
    const activeBeforeAdvance = this.calls.get(chatId);
    const endedSource = activeBeforeAdvance?.source ?? null;

    // Playlist takes priority: advance to the next queued/hold track instead of
    // leaving. Only auto-leave when nothing is queued.
    let advanced = false;
    try {
      advanced = await this.advancePlaylist(chatId);
    } catch (err) {
      this.opts.logger?.error('[tgcalls-js] playlist advance error:', err);
    }

    const active = this.calls.get(chatId);
    if (!advanced && active) {
      // Nothing queued or hold: no track is playing anymore. Mark the call idle
      // so enqueue() starts immediately and getCurrent() reports nothing playing.
      active.source = { kind: 'shell', command: '' };
    }
    const claimed = (this.eventHandlers.streamEnd?.length ?? 0) > 0;
    const willAutoLeave = !advanced && active?.autoLeave === true && !claimed;
    if (willAutoLeave) {
      this.leave(chatId).catch(() => { /* best-effort */ });
    } else if (!advanced && active) {
      this.scheduleIdleTimer(chatId);
    }
    this.emit('streamEnd', {
      chatId,
      source: endedSource,
      willAutoLeave,
    });
  }

  private async handleNativeConnectionChange(
    chatId: bigint,
    info: { state: ConnectionState },
  ): Promise<void> {
    if (isTerminalConnectionState(info.state)) {
      if (this.joining.has(chatId)) {
        // A join is still in flight: record the failure so join() rolls back
        // (native stop + LeaveGroupCall) instead of registering the call.
        this.joinConnectFailed.set(chatId, info.state);
        return;
      }
      // Do not discard ActiveCall first: its call reference and SSRC are needed
      // for phone.leaveGroupCall. Notify listeners only after remote cleanup so
      // callers can safely destroy the MTProto client from the event callback.
      await this.leaveResolved(chatId);
    }
    this.emit('connectionChange', chatId, info.state);
  }

  /** Resolve any chat ref to a marked id (-100... for channels/supergroups). */
  async resolveChatId(chat: ChatRef): Promise<bigint> {
    const cached = this.cachedChatId(chat);
    if (cached !== undefined) {return cached;}
    const id = await this.adapter.resolveChatId(chat);
    if (typeof chat === 'string') {
      const key = this.chatAliasKey(chat);
      if (key !== null) {this.chatAliases.set(key, id);}
    }
    return id;
  }

  /** Resolve numeric ids or aliases already looked up by this client, synchronously. */
  private cachedChatId(chat: ChatRef): bigint | undefined {
    if (typeof chat === 'bigint') {return chat;}
    if (typeof chat === 'number') {
      try {return BigInt(chat);} catch {return undefined;}
    }
    const value = chat.trim();
    if (/^-?\d+$/.test(value)) {
      try {return BigInt(value);} catch {return undefined;}
    }
    const key = this.chatAliasKey(value);
    return key === null ? undefined : this.chatAliases.get(key);
  }

  private chatAliasKey(chat: string): string | null {
    const value = chat.trim();
    if (!value || /^-?\d+$/.test(value)) {return null;}
    const handle = value
      .replace(/^https?:\/\/t\.me\//i, '')
      .replace(/^@/, '')
      .replace(/\/+$/, '')
      .toLowerCase();
    return handle || null;
  }

  private async joinGroupCall(
    inputCall: unknown,
    joinParams: string,
    options: JoinOptions,
  ): Promise<string> {
    return this.withConnectionParams(() => this.adapter.joinGroupCall(inputCall, joinParams, options),
      'JoinGroupCall succeeded but no UpdateGroupCallConnection was received');
  }

  private installUpdateHandler(): void {
    if (this.updateUninstall !== null) {return;}
    this.updateUninstall = this.adapter.installUpdateHandler(
      (u) => { this.emit('update', u); this.fireAndForget(() => this.handleGroupUpdate(u)); },
      (params) => { this.pendingConnectionParams = params; },
    );
  }

  private async joinPresentationCall(inputCall: unknown, presentationParams: string): Promise<string> {
    return this.withConnectionParams(() => this.adapter.joinPresentationCall(inputCall, presentationParams),
      'JoinGroupCallPresentation succeeded but no UpdateGroupCallConnection was received');
  }

  /**
   * MTProto connection updates are not reliably correlated to the chat that
   * requested them. Serialize the request and its update wait so parallel
   * joins or presentation changes cannot consume each other's parameters.
   */
  private async withConnectionParams(request: () => Promise<unknown>, errorMessage: string): Promise<string> {
    let release!: () => void;
    const previous = this.connectionParamsQueue;
    this.connectionParamsQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      this.installUpdateHandler();
      this.pendingConnectionParams = null;
      const result = await request();
      const inline = this.adapter.extractConnectionParams(result);
      if (inline !== null) {return inline;}
      for (let i = 0; i < 15; i++) {
        await sleep(200);
        if (this.pendingConnectionParams !== null) {
          const params = this.pendingConnectionParams;
          this.pendingConnectionParams = null;
          return params;
        }
      }
      throw new Error(errorMessage);
    } finally {
      this.pendingConnectionParams = null;
      release();
    }
  }

  /**
   * Stop active calls and remove update handlers before disposing the MTProto client.
   * A step that fails does not keep the others from running; its error is thrown at the end.
   */
  async dispose(options: { preserveState?: boolean } = {}): Promise<void> {
    this.disposed = true;
    const errors: unknown[] = [];
    const attempt = async (step: () => unknown): Promise<void> => {
      try { await step(); } catch (error) { errors.push(error); }
    };
    if (options.preserveState) {await attempt(() => this.flushState()); this.persistenceSuspended++;}
    await attempt(() => this.callManager?.stop());
    this.callManager = null;
    await Promise.all([...this.publishers.values()].map((publisher) => attempt(() => publisher.close())));
    this.publishers.clear();
    await attempt(() => this.conferenceController?.dispose());
    await Promise.all([...this.calls.keys()].map((chatId) => this.leave(chatId)));
    await Promise.all([...this.pendingLeave.values()]);
    if (this.updateUninstall !== null) {
      this.updateUninstall();
      this.updateUninstall = null;
    }
    this.adapter.dispose?.();
    this.nativeEvents.dispose();
    this.calls.clear();
    this.groupParticipants.forEach((controller) => controller.close());
    this.groupParticipants.clear();
    this.viewers.clear();
    this.featureNativeIds.clear();
    this.folderRecorders.clear();
    this.recordings.clear();
    this.chatAliases.clear();
    this.videoState.clear();
    this.ended.clear();
    this.idleMuted.clear();
    this.playing.clear();
    this.skipped.clear();
    this.groupPlayback.clear();
    this.playbackControls.clear();
    this.pacedAudioQueues.forEach((q) => q.interrupt());
    this.pacedAudioQueues.clear();
    this.idleTimers.forEach((t) => clearTimeout(t));
    this.idleTimers.clear();
    if (options.preserveState) {this.persistenceSuspended--;}
    if (errors.length === 1) {throw errors[0];}
    if (errors.length > 1) {throw new AggregateError(errors, 'Some calls could not be cleaned up');}
  }
}

export * from './persistence.js';
export * from './external-frames.js';
export * from './gemini-live.js';
export * from './broadcast.js';
export * from './conference.js';
export * from './rtmp.js';
export * from './participants.js';
export * from './folder-recording.js';
export * from './adapters/index.js';
export * from './errors.js';
export type { CallCheckOptions, CallDenialReason, CallEligibilityInfo } from './eligibility.js';
export { loadTl, resetTlCache, loadEvents } from './tl.js';
export {
  AUDIO_FILTER_PRESETS,
  resolveAudioFilterExpression,
  resolveDeviceMetadata,
  deviceVideoDescription,
  resolveYouTube,
  resolveYouTubeStreams,
  pcmCommand,
  audioDescription,
  videoDescription,
  probeVideo,
} from './media.js';
export { LogLevel } from 'ntgcalls';
export { P2PCallManager } from './calls.js';
export type { ListenCallsOptions, OutgoingCallOptions, CallRecordOptions, CallRecordingStopped } from './calls.js';
export { VideoQuality } from './types.js';
export type {
  ActiveCall,
  AudioFilterPreset,
  AudioSource,
  ChatRef,
  DeviceInfo,
  EditParticipantOptions,
  JoinOptions,
  JoinResult,
  LoopMode,
  MTProtoLike,
  MtcuteLike,
  MTProtoAdapter,
  MediaDevices,
  MediaState,
  NativeRecordingOptions,
  PlaybackControls,
  PlaybackFilterOptions,
  RemoteSourceInfo,
  StreamEndInfo,
  TgCallsOptions,
  VideoOptions,
} from './types.js';
