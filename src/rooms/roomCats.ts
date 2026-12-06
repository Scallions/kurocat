import { BUILTIN_WEB_CATS } from '../builtinCats';
import { KuroCatEngine } from '../catEngine';
import { buildNameTagConfigForCat } from '../catNameTag';
import type { AgentStatusKind } from '../agentCompanion';
import type { RoomAction, RoomMember, RoomMotion } from './roomProtocol';

type RoomCatLook = Pick<RoomMember, 'breed' | 'appearance'>;

const DESK_KEYS = [0x41, 0x4b, 0x45, 0x4c, 0x43, 0x20];
const MOUSE_DIRECTION = {
  'move-left': [-1, 0],
  'move-right': [1, 0],
  'move-up': [0, -1],
  'move-down': [0, 1],
} as const;

export class RoomCat {
  private readonly engine: KuroCatEngine;
  private readonly resizeObserver: ResizeObserver | null;
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  private status: AgentStatusKind | null = null;
  private running = false;
  private typing = 0;
  private releaseKey = 0;
  private heldKey: number | null = null;
  private keyIndex = 0;
  private appearanceKey = '';
  private mouseMove = 0;
  private readonly mouseReleases = new Map<string, number>();

  constructor(
    canvas: HTMLCanvasElement,
    look: RoomCatLook,
    private readonly options: { catOnly?: boolean; mouse?: boolean; liveMotion?: boolean } = {},
  ) {
    this.engine = new KuroCatEngine(canvas, { embedded: true, autoResize: false, silent: true, catOnly: options.catOnly });
    this.engine.showKeyBubbles = false;
    this.engine.setRenderScale(1.35);
    this.engine.setFpsCap(24);
    this.engine.setMouseVisible(options.mouse === true);
    this.setAppearance(look);
    this.resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(this.resize);
    if (this.resizeObserver) this.resizeObserver.observe(canvas);
    else window.addEventListener('resize', this.resize);
  }

  setVisible(visible: boolean): void {
    if (this.running === visible) return;
    this.running = visible;
    if (visible) {
      this.engine.resize();
      this.engine.start();
      this.applyStatus();
    } else {
      this.stopTyping();
      for (const [button, timer] of this.mouseReleases) {
        window.clearTimeout(timer);
        this.engine.onMouseUp(button);
      }
      this.mouseReleases.clear();
      this.engine.stop();
    }
  }

  setAppearance({ breed: fallback, appearance }: RoomCatLook): void {
    const key = JSON.stringify([fallback, appearance]);
    if (this.appearanceKey === key) return;
    this.appearanceKey = key;
    const breed = appearance?.skin ? appearance.skin.id : appearance?.breed ?? fallback;
    this.engine.setCatAppearance(breed, appearance?.skin ?? BUILTIN_WEB_CATS.find((cat) => cat.id === breed));
    this.engine.setKeyboardConfig(appearance?.layout ?? '65', appearance?.orientation ?? 'cat', appearance?.whiteKeyboard);
    this.engine.setTrackpad(this.options.mouse === true && appearance?.trackpad === true);
    this.engine.setNameTag(buildNameTagConfigForCat({
      catId: breed, builtin: !appearance?.skin, collarColor: appearance?.collar ?? 'none', catNameTags: undefined,
    }));
    this.resize();
  }

  setStatus(status: AgentStatusKind | null): void {
    if (this.status === status) return;
    this.status = status;
    if (this.running) this.applyStatus();
  }

  react(action: RoomAction): void {
    if (!this.running || this.reducedMotion) return;
    if (action === 'pet') this.engine.applyRemotePet('head');
    else this.engine.triggerHappyDemo();
  }

  tap(): void {
    if (this.running && !this.reducedMotion) this.typeKey();
  }

  lookAt(x: number, y: number, allowPetting: boolean): void {
    if (!this.running) return;
    const overCat = allowPetting && Boolean(
      this.engine.hitTestCatZoneAtClientPoint(x * window.innerWidth, y * window.innerHeight),
    );
    this.engine.onWindowCursor(x, y, overCat);
  }

  setDragging(active: boolean): void {
    if (this.running && !this.reducedMotion) this.engine.setDragging(active);
  }

  swayWhileDragging(vx: number, vy: number): void {
    if (this.running && !this.reducedMotion && (vx !== 0 || vy !== 0)) {
      this.engine.updateDragVelocity(vx, vy);
    }
  }

  animate(actions: readonly RoomMotion[]): void {
    if (!this.running || this.reducedMotion) return;
    for (const action of actions) {
      switch (action) {
        case 'key':
          this.typeKey();
          break;
        case 'left':
        case 'right':
        case 'middle':
          window.clearTimeout(this.mouseReleases.get(action));
          this.engine.onMouseDown(action);
          this.mouseReleases.set(action, window.setTimeout(() => {
            this.mouseReleases.delete(action);
            this.engine.onMouseUp(action);
          }, 110));
          break;
        case 'wheel-up':
        case 'wheel-down':
          this.engine.onMouseWheel(action === 'wheel-up' ? 1 : -1);
          break;
        default: {
          const [x, y] = MOUSE_DIRECTION[action];
          const amount = this.mouseMove++ % 2 ? 0.24 : 0.43;
          this.engine.onGlobalMouseMove(0.5 + x * amount, 0.5 + y * amount);
        }
      }
    }
  }

  dispose(): void {
    this.setVisible(false);
    if (this.resizeObserver) this.resizeObserver.disconnect();
    else window.removeEventListener('resize', this.resize);
    this.engine.releaseCachedResources();
  }

  private readonly resize = (): void => {
    if (this.running) this.engine.resize();
  };

  private applyStatus(): void {
    this.stopTyping();
    if (this.reducedMotion) return;
    switch (this.status) {
      case 'working':
        this.engine.triggerWakeDemo();
        if (!this.options.catOnly && !this.options.liveMotion) {
          this.typeKey();
          this.typing = window.setInterval(() => this.typeKey(), 350);
        }
        break;
      case 'thinking':
        this.engine.triggerCuriousDemo(4500);
        break;
      case 'waiting':
        this.engine.triggerCuriousDemo(6500);
        break;
      case 'done':
        this.engine.triggerHappyDemo();
        break;
      case 'error':
        this.engine.triggerCrossDemo();
        break;
      default:
        this.engine.triggerWakeDemo();
    }
  }

  private typeKey(): void {
    this.releaseHeldKey();
    const key = DESK_KEYS[this.keyIndex++ % DESK_KEYS.length];
    this.heldKey = key;
    this.engine.onKeyDown(key, false);
    this.releaseKey = window.setTimeout(() => {
      this.engine.onKeyUp(key);
      this.heldKey = null;
    }, 115);
  }

  private stopTyping(): void {
    window.clearInterval(this.typing);
    this.releaseHeldKey();
  }

  private releaseHeldKey(): void {
    window.clearTimeout(this.releaseKey);
    if (this.heldKey !== null) this.engine.onKeyUp(this.heldKey);
    this.heldKey = null;
  }
}
