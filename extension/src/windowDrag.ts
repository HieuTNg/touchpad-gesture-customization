import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {CustomEventType} from 'resource:///org/gnome/shell/ui/swipeTracker.js';
import {TouchpadConstants} from '../constants.js';
import {getWindowUnderPointer} from './utils/windowUnderPointer.js';
import {getVirtualKeyboard} from './utils/keyboard.js';

// same rule as mutter's own edge tiling: the side zones are drag-threshold * 6 px wide
const DRAG_THRESHOLD_TO_SNAP_ZONE_FACTOR = 6;
const DEFAULT_DRAG_THRESHOLD = 8;
// how much of the window (px) stays on screen when the cursor drags it past a side edge
const KEEP_VISIBLE = 60;

type EdgeSnap = 'top' | 'left' | 'right';

enum State {
    NONE = 0,
    PENDING = 1,
    HANDLING = 2,
    IGNORED = 3,
}

/**
 * Drags the focused window with a swipe. The swipe has to start horizontally;
 * once detected the window follows the fingers in both directions until they
 * are lifted, so this does not use SwipeTracker (which is single-axis).
 */
export class WindowDragGestureExtension implements ISubExtension {
    private _nfingers: number[];
    private _captureId = 0;
    private _state = State.NONE;
    private _window?: Meta.Window;
    private _pendingX = 0;
    private _pendingY = 0;
    private _startPointerX = 0;
    private _startPointerY = 0;
    private _dragX = 0;
    private _dragY = 0;
    private _scale = 1;
    private _snap?: EdgeSnap;
    private _edgeTiling = true;
    private _snapZone =
        DEFAULT_DRAG_THRESHOLD * DRAG_THRESHOLD_TO_SNAP_ZONE_FACTOR;
    private _pointer?: Clutter.VirtualInputDevice;
    private _pointerOffsetX = 0;
    private _pointerOffsetY = 0;
    private _restoring = false;
    private _sizeChangedId = 0;
    private _restoreTimeoutId = 0;

    constructor(nfingers: number[]) {
        this._nfingers = nfingers;
    }

    apply() {
        this._captureId = global.stage.connect(
            'captured-event::touchpad',
            this._handleEvent.bind(this)
        );
    }

    destroy() {
        if (this._captureId) {
            global.stage.disconnect(this._captureId);
            this._captureId = 0;
        }
        this._cancelRestore();
        this._window = undefined;
        this._pointer = undefined;
        this._snap = undefined;
        Main.wm._hideTilePreview();
    }

    private _handleEvent(
        _actor: Clutter.Actor | undefined,
        event: CustomEventType
    ): boolean {
        if (event.type() !== Clutter.EventType.TOUCHPAD_SWIPE)
            return Clutter.EVENT_PROPAGATE;

        const phase = event.get_gesture_phase();
        if (phase === Clutter.TouchpadGesturePhase.BEGIN) {
            this._state = State.NONE;
            this._cancelRestore();
            this._window = undefined;
        }

        if (this._state === State.IGNORED) return Clutter.EVENT_PROPAGATE;

        if (
            !this._nfingers.includes(
                event.get_touchpad_gesture_finger_count()
            ) ||
            (Main.actionMode & Shell.ActionMode.NORMAL) === 0
        ) {
            this._state = State.IGNORED;
            return Clutter.EVENT_PROPAGATE;
        }

        const [dx, dy] = event.get_gesture_motion_delta_unaccelerated();
        const multiplier = TouchpadConstants.SWIPE_MULTIPLIER;

        if (this._state === State.NONE) {
            if (dx === 0 && dy === 0) return Clutter.EVENT_PROPAGATE;
            this._pendingX = 0;
            this._pendingY = 0;
            this._state = State.PENDING;
        }

        if (this._state === State.PENDING) {
            this._pendingX += dx * multiplier;
            this._pendingY += dy * multiplier;
            if (
                Math.hypot(this._pendingX, this._pendingY) <
                TouchpadConstants.DRAG_THRESHOLD_DISTANCE
            )
                return Clutter.EVENT_PROPAGATE;

            // only a horizontal start begins the drag; vertical swipes belong to other gestures
            if (
                Math.abs(this._pendingX) <= Math.abs(this._pendingY) ||
                !this._beginDrag()
            ) {
                this._state = State.IGNORED;
                return Clutter.EVENT_PROPAGATE;
            }
            this._state = State.HANDLING;
        }

        switch (phase) {
            case Clutter.TouchpadGesturePhase.BEGIN:
            case Clutter.TouchpadGesturePhase.UPDATE: {
                const speed =
                    multiplier *
                    this._scale *
                    TouchpadConstants.WINDOW_DRAG_MULTIPLIER;
                this._dragX += dx * speed;
                this._dragY += dy * speed;
                // while a maximized window is being restored, just collect the movement
                if (!this._restoring) this._moveWindow();
                break;
            }
            case Clutter.TouchpadGesturePhase.END:
            case Clutter.TouchpadGesturePhase.CANCEL: {
                const window = this._window;
                const snap = this._snap;
                this._state = State.NONE;
                this._cancelRestore();
                this._window = undefined;
                this._snap = undefined;
                Main.wm._hideTilePreview();
                if (
                    window &&
                    snap &&
                    phase === Clutter.TouchpadGesturePhase.END
                )
                    this._applySnap(window, snap);
                break;
            }
        }
        return Clutter.EVENT_STOP;
    }

    private _beginDrag(): boolean {
        const window = getWindowUnderPointer();

        // fullscreen windows report allows_move() == false until they are restored
        if (!window || (!window.is_fullscreen() && !window.allows_move()))
            return false;

        this._window = window;
        this._dragX = 0;
        this._dragY = 0;
        this._snap = undefined;
        this._readEdgeTilingSettings();
        if (this._needsRestore(window)) {
            // restore first; the drag starts from wherever the restored window lands
            this._restoring = true;
            this._sizeChangedId = window.connect('size-changed', () =>
                this._finishRestore()
            );
            this._restoreTimeoutId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                250,
                () => {
                    this._restoreTimeoutId = 0;
                    this._finishRestore();
                    return GLib.SOURCE_REMOVE;
                }
            );
            this._restoreStep(window);
        } else {
            this._setStartPosition(window);
        }
        // same speed on both axes: a full touchpad width moves the window one monitor width
        this._scale =
            global.display.get_monitor_geometry(window.get_monitor()).width /
            TouchpadConstants.TOUCHPAD_BASE_WIDTH;
        return true;
    }

    private _setStartPosition(window: Meta.Window) {
        const rect = window.get_frame_rect();

        // the pointer keeps its place relative to the window (pulled inside it
        // if the restored window no longer covers the pointer)
        const [px, py] = global.get_pointer();
        this._pointerOffsetX = Math.min(
            Math.max(px - rect.x, 0),
            rect.width - 1
        );
        this._pointerOffsetY = Math.min(
            Math.max(py - rect.y, 0),
            rect.height - 1
        );
        this._startPointerX = rect.x + this._pointerOffsetX;
        this._startPointerY = rect.y + this._pointerOffsetY;
    }

    // leave fullscreen, then maximized; a fullscreen window that was maximized
    // before goes back to maximized, so this runs again after each size change
    private _restoreStep(window: Meta.Window) {
        if (window.is_fullscreen()) window.unmake_fullscreen();
        else if (window.is_maximized()) window.unmaximize();
        else if (this._needsRestore(window))
            window.set_unmaximize_flags(Meta.MaximizeFlags.BOTH);
    }

    // fullscreen, maximized or tiled; a half-screen tile is a one-axis maximize flag
    // so is_maximized() alone misses it
    private _needsRestore(window: Meta.Window): boolean {
        return (
            window.is_fullscreen() ||
            window.is_maximized() ||
            window.get_maximize_flags() !== Meta.MaximizeFlags.NONE
        );
    }

    private _finishRestore() {
        const window = this._window;
        if (
            window &&
            this._needsRestore(window) &&
            this._restoreTimeoutId
        ) {
            this._restoreStep(window);
            return;
        }
        this._cancelRestore();
        if (!window) return;
        this._setStartPosition(window);
        this._moveWindow();
    }

    private _cancelRestore() {
        if (this._sizeChangedId) {
            this._window?.disconnect(this._sizeChangedId);
            this._sizeChangedId = 0;
        }
        if (this._restoreTimeoutId) {
            GLib.source_remove(this._restoreTimeoutId);
            this._restoreTimeoutId = 0;
        }
        this._restoring = false;
    }

    private _moveWindow() {
        const window = this._window;
        if (!window) return;

        const rect = window.get_frame_rect();
        const monitor = global.display.get_monitor_geometry(
            window.get_monitor()
        );
        const area = Main.layoutManager.getWorkAreaForMonitor(
            window.get_monitor()
        );

        // the cursor leads: it travels the whole screen and the window follows it
        const desiredX = this._startPointerX + this._dragX;
        const desiredY = this._startPointerY + this._dragY;
        const cursorX = Math.min(
            Math.max(desiredX, monitor.x),
            monitor.x + monitor.width - 1
        );
        const cursorY = Math.min(
            Math.max(desiredY, monitor.y),
            monitor.y + monitor.height - 1
        );

        // store the clamped offset so reversing direction responds immediately
        this._dragX = cursorX - this._startPointerX;
        this._dragY = cursorY - this._startPointerY;

        // the window may hang off the sides but is never lost: its titlebar stays reachable
        const x = Math.min(
            Math.max(
                cursorX - this._pointerOffsetX,
                area.x - rect.width + KEEP_VISIBLE
            ),
            area.x + area.width - KEEP_VISIBLE
        );
        const y = Math.min(
            Math.max(cursorY - this._pointerOffsetY, area.y),
            area.y + area.height - KEEP_VISIBLE
        );
        window.move_frame(true, Math.round(x), Math.round(y));
        this._updateSnap(window, cursorX, cursorY, monitor, area);

        this._pointer ??= global.stage.context
            .get_backend()
            .get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
        this._pointer.notify_absolute_motion(
            GLib.get_monotonic_time(),
            cursorX,
            cursorY
        );
    }

    // honour the same preferences mutter uses for mouse drags
    private _readEdgeTilingSettings() {
        const read = <T>(
            schemaId: string,
            readValue: (settings: Gio.Settings) => T,
            fallback: T
        ): T => {
            try {
                const source = Gio.SettingsSchemaSource.get_default();
                if (!source?.lookup(schemaId, true)) return fallback;
                return readValue(new Gio.Settings({schema_id: schemaId}));
            } catch (_e) {
                return fallback;
            }
        };
        this._edgeTiling = read(
            'org.gnome.mutter',
            settings => settings.get_boolean('edge-tiling'),
            true
        );
        const dragThreshold = read(
            'org.gnome.desktop.peripherals.mouse',
            settings => settings.get_int('drag-threshold'),
            DEFAULT_DRAG_THRESHOLD
        );
        this._snapZone = dragThreshold * DRAG_THRESHOLD_TO_SNAP_ZONE_FACTOR;
    }

    // like dragging by the titlebar: the cursor touching the top edge previews maximize,
    // the left/right edge previews that half, using the shell's own blue tile preview
    private _updateSnap(
        window: Meta.Window,
        cursorX: number,
        cursorY: number,
        monitor: Mtk.Rectangle,
        area: Mtk.Rectangle
    ) {
        // same zones as mutter's window drag: the inner vertical edges of the work area
        // (zone wide) for the halves, the top bar band for maximize; sides win over top
        let snap: EdgeSnap | undefined;
        if (this._edgeTiling) {
            if (cursorX >= monitor.x && cursorX < area.x + this._snapZone)
                snap = 'left';
            else if (
                cursorX >= area.x + area.width - this._snapZone &&
                cursorX < monitor.x + monitor.width
            )
                snap = 'right';
            else if (
                window.can_maximize() &&
                cursorY >= monitor.y &&
                cursorY <= area.y
            )
                snap = 'top';
        }

        if (snap === this._snap) return;
        this._snap = snap;
        if (!snap) {
            Main.wm._hideTilePreview();
            return;
        }

        const half = Math.floor(area.width / 2);
        const box = {
            top: [area.x, area.y, area.width, area.height],
            left: [area.x, area.y, half, area.height],
            right: [area.x + half, area.y, area.width - half, area.height],
        }[snap];
        Main.wm._showTilePreview(
            null,
            window,
            new Mtk.Rectangle({
                x: box[0],
                y: box[1],
                width: box[2],
                height: box[3],
            }),
            window.get_monitor()
        );
    }

    private _applySnap(window: Meta.Window, snap: EdgeSnap) {
        if (snap === 'top') {
            window.maximize();
            return;
        }
        // Super+Left/Right acts on the focused window, so focus the dragged one first
        if (window !== global.display.get_focus_window())
            Main.activateWindow(window);
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 50, () => {
            getVirtualKeyboard().sendKeys([
                Clutter.KEY_Super_L,
                snap === 'left' ? Clutter.KEY_Left : Clutter.KEY_Right,
            ]);
            return GLib.SOURCE_REMOVE;
        });
    }
}
