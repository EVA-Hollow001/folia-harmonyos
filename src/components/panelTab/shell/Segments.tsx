import React, { useEffect, useId } from 'react';
import { motion } from 'framer-motion';
import { kitTransition, useKitReducedMotion } from '../../modal/settings/kit/motion';
import { Tooltip } from '../../modal/settings/kit/Tooltip';
import { useOhosSwipeSelect } from '../../../hooks/useOhosSwipeSelect';

// src/components/panelTab/shell/Segments.tsx
// The panel's choice between a few options that are all in view: the tab row, the theme source,
// light or dark. It is the settings kit's Segmented with what the panel needs on top: an icon or a
// mark before the name, an option that shows its icon alone and says its name in a tooltip, a form
// that fills its row, and attributes on each option for the tests and the lessons. The raised mark
// under the chosen option slides to a new choice.

export type Segment<T extends string> = {
    value: T;
    /** The name. Where only the icon shows, it is the tooltip and the accessible name. */
    label: string;
    icon?: React.ReactNode;
    /** Shows the icon without the name. */
    iconOnly?: boolean;
    /** Dimmed and out of reach. */
    disabled?: boolean;
    /** A tooltip in place of the name: why the option is out of reach. */
    tip?: string;
    /** data-* attributes for the option's button. */
    data?: Record<`data-${string}`, string>;
};

const SIZE = {
    s: { box: 'h-7 rounded-lg', option: 'rounded-md', markRadius: 6 },
    m: { box: 'h-8 rounded-lg', option: 'rounded-md', markRadius: 6 },
    l: { box: 'h-9 rounded-[10px]', option: 'rounded-lg', markRadius: 8 },
} as const;

type SegmentsProps<T extends string> = {
    value: T;
    options: ReadonlyArray<Segment<T>>;
    /** Called for a new choice, not for a press on the one already chosen. */
    onChange: (value: T) => void;
    size?: keyof typeof SIZE;
    /** Takes the width of its row; the options share it. */
    fill?: boolean;
};

export const Segments = <T extends string>({ value, options, onChange, size = 'm', fill }: SegmentsProps<T>): React.ReactElement => {
    const markId = useId();
    const reduced = useKitReducedMotion();
    const look = SIZE[size];
    const { ref: stripRef, bindGlowHost, handlers: stripHandlers } = useOhosSwipeSelect<HTMLDivElement>({
        axis: 'x',
        itemSelector: 'button[data-segment-value]',
        glowOnly: options.length > 4,
        onSelectByEl: (el) => {
            const nextVal = el.dataset.segmentValue as T | undefined;
            if (nextVal !== undefined && nextVal !== value) onChange(nextVal);
        },
    });
    // 当 Tab 超出宽度横向溢出时，自动把当前选中项滑入可见区
    useEffect(() => {
        const container = stripRef.current;
        if (!container || container.scrollWidth <= container.clientWidth + 2) return;
        const buttons = container.querySelectorAll<HTMLButtonElement>('button[data-segment-value]');
        for (let i = 0; i < buttons.length; i += 1) {
            if (buttons[i].dataset.segmentValue === value) {
                buttons[i].scrollIntoView({
                    behavior: reduced ? 'auto' : 'smooth',
                    inline: 'nearest',
                    block: 'nearest',
                });
                break;
            }
        }
    }, [reduced, stripRef, value]);
    // Where some options show only an icon, they share the room and the named ones take what they need.
    const hasIconOnly = options.some(option => option.iconOnly);

    return (
        <div
            ref={bindGlowHost}
            className={`ohos-immersive-strip ohos-immersive-clip ${fill ? 'flex w-full' : 'inline-flex max-w-full'} bg-[var(--st-fill)] p-0.5 ${look.box}`}
        >
            <div
                ref={stripRef}
                {...stripHandlers}
                role="group"
                className={`relative z-10 flex h-full ${fill ? 'w-full' : ''} min-w-0 items-center overflow-x-auto hide-scrollbar ${look.option}`}
            >
                {options.map((option) => {
                    const selected = option.value === value;
                    const share = !fill
                        ? `shrink-0${option.iconOnly ? ' w-[30px]' : ''}`
                        : option.iconOnly
                            ? 'min-w-[30px] flex-[1_0_30px]'
                            : (hasIconOnly ? 'shrink-0 min-w-max' : 'min-w-0 flex-[1_1_auto]');
                    return (
                        <Tooltip key={option.value} text={option.tip ?? (option.iconOnly ? option.label : undefined)} className={`relative z-10 flex h-full ${share}`}>
                            <button
                                type="button"
                                {...option.data}
                                data-segment-value={option.value}
                                aria-pressed={selected}
                                aria-label={option.iconOnly ? option.label : undefined}
                                aria-disabled={option.disabled || undefined}
                                onClick={() => {
                                    if (!selected && !option.disabled) onChange(option.value);
                                }}
                                className={`st-t-fast st-focus-inside relative flex h-full w-full min-w-0 items-center justify-center whitespace-nowrap text-[13px] transition-[color,opacity] ${look.option} ${option.iconOnly ? '' : 'px-2.5'} ${option.disabled ? 'cursor-not-allowed opacity-40' : ''} ${selected ? 'text-[color:var(--st-t1)]' : `text-[color:var(--st-t2)]${option.disabled ? '' : ' hover:text-[color:var(--st-t1)]'}`}`}
                            >
                                {selected && (
                                    // One element shared by the options: framer-motion moves it from the
                                    // old choice to the new one, and only when the choice changes.
                                    <motion.span
                                        layoutId={markId}
                                        layoutDependency={value}
                                        transition={kitTransition('move', reduced)}
                                        className="ohos-immersive-pill absolute inset-0 bg-[var(--st-raise)]"
                                        style={{ borderRadius: look.markRadius }}
                                    />
                                )}
                                <span className="relative flex min-w-0 items-center gap-1.5">
                                    {option.icon}
                                    {!option.iconOnly && <span className="truncate">{option.label}</span>}
                                </span>
                            </button>
                        </Tooltip>
                    );
                })}
            </div>
        </div>
    );
};

export default Segments;
