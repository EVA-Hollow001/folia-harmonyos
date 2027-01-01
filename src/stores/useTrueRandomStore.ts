import { create } from 'zustand';
import type { SongResult } from '../types';
import { getPlaybackSongKey } from '../utils/appPlaybackGuards';
import { pickTrueRandomPlayableIndex } from '../utils/trueRandom';

// src/stores/useTrueRandomStore.ts
// 「真随机模式」的运行态：维护独立抽歌预摇结果（pendingNextKey，供下一首按钮、预告卡片与 HiFi 无缝预载保持一致）
// 以及完整「上一首」回溯历史栈（historyKeys，上限 100 首）。

const MAX_HISTORY_KEYS = 100;
const FNV_OFFSET = 0x811c9dc5;

const queueSigOf = (queue: readonly SongResult[]): string => {
    let hash = FNV_OFFSET;
    for (let i = 0; i < queue.length; i += 1) {
        const key = getPlaybackSongKey(queue[i]);
        for (let j = 0; j < key.length; j += 1) {
            hash = Math.imul(hash ^ key.charCodeAt(j), 0x01000193);
        }
        hash = Math.imul(hash ^ 0xff, 0x01000193);
    }
    return `${queue.length}:${(hash >>> 0).toString(16)}`;
};

interface TrueRandomState {
    historyKeys: string[];
    pendingNextKey: string | null;
    forCurrentKey: string | null;
    forQueueSig: string;
}

export const useTrueRandomStore = create<TrueRandomState>(() => ({
    historyKeys: [],
    pendingNextKey: null,
    forCurrentKey: null,
    forQueueSig: '',
}));

/** 纯只读查看当前预摇的下一首（绝不在 render 期调用 setState）。 */
export const peekTrueRandomNext = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
): SongResult | null => {
    if (!currentSong || queue.length <= 1) return null;
    const state = useTrueRandomStore.getState();
    const currentKey = getPlaybackSongKey(currentSong);
    const sig = queueSigOf(queue);
    if (!state.pendingNextKey || state.forCurrentKey !== currentKey || state.forQueueSig !== sig) {
        return null;
    }
    if (state.pendingNextKey === currentKey) return null;
    return queue.find(song => getPlaybackSongKey(song) === state.pendingNextKey) ?? null;
};

/** 只读查看历史栈中最近一首仍存在于当前队列且不同于当前曲目的下标。 */
export const peekTrueRandomPrevIndex = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
): number => {
    if (!currentSong || queue.length === 0) return -1;
    const currentKey = getPlaybackSongKey(currentSong);
    const { historyKeys } = useTrueRandomStore.getState();
    for (let i = historyKeys.length - 1; i >= 0; i -= 1) {
        const key = historyKeys[i];
        if (!key || key === currentKey) continue;
        const idx = queue.findIndex(song => getPlaybackSongKey(song) === key);
        if (idx >= 0) return idx;
    }
    return -1;
};

/** 在 effect / 事件处理器里确保存在与当前队列、曲目匹配的预摇下一首。 */
export const peekOrRollTrueRandomNext = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
    isPlayable: (song: SongResult) => boolean,
): SongResult | null => {
    if (!currentSong || queue.length <= 1) {
        if (useTrueRandomStore.getState().pendingNextKey !== null) {
            useTrueRandomStore.setState({ pendingNextKey: null, forCurrentKey: null, forQueueSig: '' });
        }
        return null;
    }
    const currentKey = getPlaybackSongKey(currentSong);
    const sig = queueSigOf(queue);
    const state = useTrueRandomStore.getState();
    if (
        state.pendingNextKey
        && state.forCurrentKey === currentKey
        && state.forQueueSig === sig
        && state.pendingNextKey !== currentKey
    ) {
        const existing = queue.find(song => getPlaybackSongKey(song) === state.pendingNextKey);
        if (existing && isPlayable(existing)) return existing;
    }
    const currentIndex = queue.findIndex(song => getPlaybackSongKey(song) === currentKey);
    const nextIndex = pickTrueRandomPlayableIndex(queue, currentIndex, isPlayable);
    const nextSong = nextIndex >= 0 ? queue[nextIndex] : null;
    const nextKey = nextSong ? getPlaybackSongKey(nextSong) : null;
    if (state.pendingNextKey !== nextKey || state.forCurrentKey !== currentKey || state.forQueueSig !== sig) {
        useTrueRandomStore.setState({
            pendingNextKey: nextKey,
            forCurrentKey: currentKey,
            forQueueSig: sig,
        });
    }
    return nextSong;
};

/** 强制重新摇取一首全新的真随机下一首。 */
export const rerollTrueRandomNext = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
    isPlayable: (song: SongResult) => boolean,
): SongResult | null => {
    if (!currentSong || queue.length <= 1) {
        useTrueRandomStore.setState({ pendingNextKey: null, forCurrentKey: null, forQueueSig: '' });
        return null;
    }
    const currentKey = getPlaybackSongKey(currentSong);
    const sig = queueSigOf(queue);
    const currentIndex = queue.findIndex(song => getPlaybackSongKey(song) === currentKey);
    const nextIndex = pickTrueRandomPlayableIndex(queue, currentIndex, isPlayable);
    const nextSong = nextIndex >= 0 ? queue[nextIndex] : null;
    useTrueRandomStore.setState({
        pendingNextKey: nextSong ? getPlaybackSongKey(nextSong) : null,
        forCurrentKey: currentKey,
        forQueueSig: sig,
    });
    return nextSong;
};

/** 消费预摇结果（无效或冲突时当场重摇）并把当前曲目压入历史栈。 */
export const consumeTrueRandomNext = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
    isPlayable: (song: SongResult) => boolean,
    options?: { recordHistory?: boolean; excludeKey?: string | null },
): number => {
    if (queue.length === 0) return -1;
    const currentKey = currentSong ? getPlaybackSongKey(currentSong) : null;
    const excludeKey = options?.excludeKey ?? null;
    const sig = queueSigOf(queue);
    const state = useTrueRandomStore.getState();

    let nextIndex = -1;
    if (
        currentKey !== null
        && state.pendingNextKey
        && state.forCurrentKey === currentKey
        && state.forQueueSig === sig
        && state.pendingNextKey !== currentKey
        && state.pendingNextKey !== excludeKey
    ) {
        const candidateIdx = queue.findIndex(song => getPlaybackSongKey(song) === state.pendingNextKey);
        if (candidateIdx >= 0 && isPlayable(queue[candidateIdx])) {
            nextIndex = candidateIdx;
        }
    }

    if (nextIndex < 0) {
        const currentIndex = currentKey !== null ? queue.findIndex(song => getPlaybackSongKey(song) === currentKey) : -1;
        nextIndex = pickTrueRandomPlayableIndex(
            queue,
            currentIndex,
            (song) => {
                const k = getPlaybackSongKey(song);
                if (excludeKey !== null && k === excludeKey) return false;
                return isPlayable(song);
            },
        );
    }

    let nextHistory = state.historyKeys;
    if (options?.recordHistory !== false && currentKey !== null && nextIndex >= 0) {
        if (nextHistory[nextHistory.length - 1] !== currentKey) {
            nextHistory = [...nextHistory, currentKey];
            if (nextHistory.length > MAX_HISTORY_KEYS) {
                nextHistory = nextHistory.slice(nextHistory.length - MAX_HISTORY_KEYS);
            }
        }
    }

    useTrueRandomStore.setState({
        historyKeys: nextHistory,
        pendingNextKey: null,
        forCurrentKey: null,
        forQueueSig: '',
    });
    return nextIndex;
};

/** 从历史栈弹出上一首在当前队列内仍存在的曲目下标；并把当前曲目设为 pendingNextKey。 */
export const popTrueRandomPrevIndex = (
    queue: readonly SongResult[],
    currentSong: SongResult | null,
    isPlayable?: (song: SongResult) => boolean,
): number => {
    if (!currentSong || queue.length === 0) return -1;
    const currentKey = getPlaybackSongKey(currentSong);
    const sig = queueSigOf(queue);
    const history = [...useTrueRandomStore.getState().historyKeys];
    while (history.length > 0) {
        const prevKey = history.pop()!;
        if (!prevKey || prevKey === currentKey) continue;
        const idx = queue.findIndex(song => getPlaybackSongKey(song) === prevKey);
        if (idx >= 0 && (!isPlayable || isPlayable(queue[idx]))) {
            useTrueRandomStore.setState({
                historyKeys: history,
                pendingNextKey: currentKey,
                forCurrentKey: prevKey,
                forQueueSig: sig,
            });
            return idx;
        }
    }
    useTrueRandomStore.setState({ historyKeys: history });
    return -1;
};

export const clearTrueRandomState = (): void => {
    useTrueRandomStore.setState({
        historyKeys: [],
        pendingNextKey: null,
        forCurrentKey: null,
        forQueueSig: '',
    });
};
