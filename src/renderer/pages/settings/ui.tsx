// Small flat building blocks shared by swyr://settings and swyr://extensions.
import type { ButtonHTMLAttributes, ReactNode } from 'react'

export function Card({ children }: { children: ReactNode }): ReactNode {
  return <div className="mb-6 overflow-hidden rounded-xl border border-[var(--card-border)] bg-[var(--card)]">{children}</div>
}

export function Section({ title, children, note, setting }: { title: string; children: ReactNode; note?: ReactNode; setting?: string }): ReactNode {
  return (
    <section data-setting={setting}>
      <h2 className="mb-2 text-[13px] font-bold uppercase tracking-wide">{title}</h2>
      {note && <div className="mb-2 text-[13px]">{note}</div>}
      <Card>{children}</Card>
    </section>
  )
}

export function Row({ label, detail, children, setting }: { label: ReactNode; detail?: ReactNode; children?: ReactNode; setting?: string }): ReactNode {
  return (
    <div data-setting={setting} className="flex min-h-[52px] flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[var(--card-border)] px-4 py-2.5 last:border-b-0">
      <div className="min-w-0 flex-[1_1_8rem]">
        <div className="text-[14px] font-semibold">{label}</div>
        {detail && <div className="mt-0.5 text-[12.5px] leading-snug">{detail}</div>}
      </div>
      {/* when the row is too narrow the controls move under the label, and wrap among themselves, instead of
          running over the label and out of the card */}
      {children !== undefined && <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">{children}</div>}
    </div>
  )
}

export function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }): ReactNode {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label}
      onClick={() => onChange(!on)}
      className={`relative h-[22px] w-[38px] shrink-0 rounded-full transition-colors ${on ? 'bg-[var(--accent)]' : 'bg-[var(--toggle-off)]'}`}
    >
      <span
        className="absolute top-[3px] h-4 w-4 rounded-full bg-white shadow-sm transition-[left]"
        style={{ left: on ? 19 : 3 }}
      />
    </button>
  )
}

export function Button({ kind = 'plain', className = '', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'plain' | 'primary' | 'danger' }): ReactNode {
  const look =
    kind === 'primary'
      ? 'bg-[var(--accent)] text-[var(--content)]'
      : kind === 'danger'
        ? 'bg-[var(--select)] text-[var(--danger)]'
        : 'bg-[var(--select)]'
  return (
    <button
      {...rest}
      className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-[13px] font-semibold hover:brightness-95 disabled:cursor-default disabled:opacity-50 ${look} ${className}`}
    />
  )
}

export const inputClass =
  'rounded-lg border border-[var(--card-border)] bg-[var(--content)] px-2.5 py-1.5 text-[13px] font-medium outline-none focus:border-[var(--accent)]'
export const selectClass = 'rounded-lg bg-[var(--select)] px-2 py-1.5 text-[13px] font-semibold outline-none'
