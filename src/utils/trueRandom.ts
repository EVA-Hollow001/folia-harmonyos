// src/utils/trueRandom.ts
// 硬件级密码学真随机工具（优先使用 Web Crypto CSPRNG `crypto.getRandomValues`），
// 通过无偏拒绝采样避免取模偏差，保证每次抽歌在当前可播曲目集合上严格等概率独立分布。

const UINT32_RANGE = 0x100000000;

/** 返回 [0, 2^32 - 1] 均匀分布的无符号 32 位整数。 */
export const cryptoRandomUint32 = (): number => {
    const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
    if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
        const buf = new Uint32Array(1);
        cryptoApi.getRandomValues(buf);
        return buf[0] >>> 0;
    }
    return Math.floor(Math.random() * UINT32_RANGE) >>> 0;
};

/** 返回 [0, max - 1] 无偏均匀分布的整数（拒绝采样消除取模偏差）。 */
export const cryptoRandomInt = (max: number): number => {
    const upper = Math.floor(max);
    if (!Number.isFinite(upper) || upper <= 1) return 0;
    const limit = Math.floor(UINT32_RANGE / upper) * upper;
    for (let attempt = 0; attempt < 32; attempt += 1) {
        const value = cryptoRandomUint32();
        if (value < limit) return value % upper;
    }
    return cryptoRandomUint32() % upper;
};

/** 返回 [0, 1) 均匀分布的浮点数，可直接作为 `shuffledCopy` 的默认随机源。 */
export const cryptoRandomFloat = (): number => cryptoRandomUint32() / UINT32_RANGE;

/**
 * 在可播曲目里独立等概率抽取下一首下标（排除当前曲目，除非可播曲目仅剩 1 首）。
 * 没有其他可播曲目时返回 -1（由调用方决定列表循环重播或停止）。
 */
export const pickTrueRandomPlayableIndex = <T>(
    queue: readonly T[],
    currentIndex: number,
    isPlayable: (item: T) => boolean,
    randomInt: (max: number) => number = cryptoRandomInt,
): number => {
    if (queue.length === 0) return -1;
    const playable: number[] = [];
    for (let i = 0; i < queue.length; i += 1) {
        if (isPlayable(queue[i])) playable.push(i);
    }
    if (playable.length === 0) return -1;
    if (playable.length === 1) {
        return playable[0] === currentIndex ? -1 : playable[0];
    }
    const candidates = currentIndex >= 0 ? playable.filter(i => i !== currentIndex) : playable;
    if (candidates.length === 0) return -1;
    return candidates[randomInt(candidates.length)];
};
