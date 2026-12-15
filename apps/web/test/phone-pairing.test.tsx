import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAIRING_EMBED_ORIGIN, PAIRING_EMBED_URL, PhonePairingSection } from '../src/settings/PhonePairingSection';

/**
 * The pairing panel hosts the desktop service's page in an iframe and reports
 * only what the handshake proves. These tests drive the real message bus and
 * the real three-second clock: a forged or misdirected ready signal must never
 * turn the status green, and a silent service must end at the Open.cmd hint.
 */

const frame = () => screen.getByTitle('Selbstlauf 手机配对') as HTMLIFrameElement;

function announce(overrides: { origin?: string; source?: MessageEventSource | null; data?: unknown } = {}) {
  const event = new MessageEvent('message', {
    data: overrides.data === undefined ? { type: 'orchester-pairing-ready' } : overrides.data,
    origin: overrides.origin ?? PAIRING_EMBED_ORIGIN,
    source: overrides.source === undefined ? frame().contentWindow : overrides.source,
  });
  act(() => { window.dispatchEvent(event); });
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('phone pairing section', () => {
  it('embeds the fixed pairing URL at full width with an accessible title', () => {
    render(<PhonePairingSection />);
    expect(screen.getByRole('heading', { name: 'Selbstlauf 手机配对' })).toBeInTheDocument();
    const embed = frame();
    expect(embed).toHaveAttribute('src', 'http://127.0.0.1:48921/pairing?embed=1');
    expect(embed).toHaveClass('phone-pairing__frame');
    expect(embed).not.toBeVisible();
    const fallback = screen.getByRole('link', { name: '在浏览器中打开' });
    expect(fallback).toHaveAttribute('href', 'http://127.0.0.1:48921/pairing');
    expect(fallback).toHaveAttribute('target', '_blank');
    expect(fallback).toHaveAttribute('rel', 'noopener noreferrer');
    const style = getComputedStyle(embed);
    expect(style.width).toBe('100%');
    expect(style.height).toBe('460px');
    expect(screen.getByRole('status')).toHaveTextContent('正在连接本机配对服务…');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports readiness only for the exact origin, source window and message type', () => {
    render(<PhonePairingSection />);
    announce({ origin: 'http://127.0.0.1:48922' });
    announce({ origin: 'http://evil.example' });
    announce({ source: window });
    announce({ source: null });
    announce({ data: { type: 'something-else' } });
    announce({ data: 'orchester-pairing-ready' });
    announce({ data: null });
    expect(screen.getByRole('status')).toHaveTextContent('正在连接本机配对服务…');
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Open.cmd');
  });

  it('accepts the genuine handshake and never shows the stalled notice afterwards', () => {
    render(<PhonePairingSection />);
    announce();
    expect(screen.getByRole('status')).toHaveTextContent('配对服务已就绪');
    expect(frame()).toBeVisible();
    expect(frame().closest('[aria-busy]')).toHaveAttribute('aria-busy', 'false');
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('配对服务已就绪');
  });

  it('waits three seconds before pointing at Open.cmd, not one moment sooner', () => {
    render(<PhonePairingSection />);
    act(() => { vi.advanceTimersByTime(2_999); });
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Open.cmd');
    expect(screen.queryByTitle('Selbstlauf 手机配对')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('配对页面未就绪');
    expect(screen.getByRole('link', { name: '在浏览器中打开' })).toBeVisible();
    expect(screen.getByRole('button', { name: '重新加载' })).toBeEnabled();
  });

  it('reloads into a fresh iframe and a fresh handshake window', () => {
    render(<PhonePairingSection />);
    const first = frame();
    act(() => { vi.advanceTimersByTime(3_000); });
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    const second = frame();
    expect(second).not.toBe(first);
    expect(second).toHaveAttribute('src', PAIRING_EMBED_URL);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('正在连接本机配对服务…');
    // A late signal from the discarded document must not bless the new attempt.
    announce({ source: first.contentWindow });
    expect(screen.getByRole('status')).toHaveTextContent('正在连接本机配对服务…');
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
    announce();
    expect(screen.getByRole('status')).toHaveTextContent('配对服务已就绪');
  });

  it('stops the clock and the listener when the section closes', () => {
    const view = render(<PhonePairingSection />);
    const removed = vi.spyOn(window, 'removeEventListener');
    view.unmount();
    expect(removed).toHaveBeenCalledWith('message', expect.any(Function));
    removed.mockRestore();
    expect(vi.getTimerCount()).toBe(0);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the demo note instead of contacting a service that is not there', () => {
    render(<PhonePairingSection demo />);
    expect(screen.getByRole('note')).toHaveTextContent('演示模式不提供手机配对。');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByTitle('Selbstlauf 手机配对')).toBeNull();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
