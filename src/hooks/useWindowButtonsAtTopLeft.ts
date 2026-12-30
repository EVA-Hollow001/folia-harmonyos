import { usePlayerChromeSettingsStore } from '../stores/usePlayerChromeSettingsStore';
import { useNativeTrafficLights } from './useNativeTrafficLights';

// Whether the window's own buttons sit in the top-left corner: the drawn ones moved to the left,
// or the macOS traffic lights. Pages lower their back button out of the way while this is true.
export const useWindowButtonsAtTopLeft = (): boolean => {
    const side = usePlayerChromeSettingsStore(state => state.titlebarSide);
    const nativeTrafficLights = useNativeTrafficLights();
    // 未知（null）当作 false：原生红绿灯确认存在后下一帧再让出按钮位。
    return typeof window !== 'undefined' && Boolean(window.electron) && (side === 'left' || nativeTrafficLights === true);
};
