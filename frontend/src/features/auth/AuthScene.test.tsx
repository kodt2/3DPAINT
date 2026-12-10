import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EffectsToggle } from './EffectsToggle';
import AuthScene from './AuthScene';

/**
 * Unit tests for the scene shell (step 3c.7b-4). jsdom has no WebGL, so the
 * renderer is mocked and `isWebGLAvailable` is stubbed: what is verified here
 * is the *wiring* — which renderer calls happen for which mode, that a lost
 * context or a frozen quality state switches to the still image, and that
 * unmounting disposes everything. The policy itself is covered by
 * scene/quality.test.ts, the pixels by the e2e WebGL project.
 */
const rendererMock = vi.hoisted(() => {
  const instances: Array<{
    options: Record<string, unknown>;
    calls: string[];
    frame: (now: number) => void;
  }> = [];
  class FakeRenderer {
    options: Record<string, unknown>;
    calls: string[] = [];
    isLoaded = true;
    constructor(_host: HTMLElement, options: Record<string, unknown>) {
      this.options = options;
      instances.push({
        options,
        calls: this.calls,
        frame: (now: number) => (options.onFrame as (t: number) => void)?.(now),
      });
    }
    setStage() {
      this.calls.push('setStage');
    }
    setDpr() {
      this.calls.push('setDpr');
    }
    load() {
      this.calls.push('load');
    }
    start() {
      this.calls.push('start');
    }
    stop() {
      this.calls.push('stop');
    }
    dispose() {
      this.calls.push('dispose');
    }
    renderOnce() {
      this.calls.push('renderOnce');
    }
    getResourceStats() {
      return { loaded: true, geometries: 2, textures: 5, programs: 1 };
    }
  }
  return { instances, FakeRenderer };
});

vi.mock('./scene/auth-scene-renderer', () => ({
  AuthSceneRenderer: rendererMock.FakeRenderer,
}));

const webgl = vi.hoisted(() => ({ available: true }));
vi.mock('../viewer/webgl', () => ({
  isWebGLAvailable: () => webgl.available,
}));

const STAGE = { mode: 'login', filled: 0 } as const;

beforeEach(() => {
  rendererMock.instances.length = 0;
  webgl.available = true;
  window.localStorage.clear();
});

describe('AuthScene', () => {
  it('mounts the renderer, loads the model and starts drawing', async () => {
    const onLive = vi.fn();
    render(<AuthScene stage={STAGE} mode="auto" onLiveChange={onLive} />);

    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    const { calls, options } = rendererMock.instances[0];
    expect(calls).toContain('load');
    expect(calls).toContain('start');
    // jsdom has no matchMedia, so the coarse-pointer probe says "not touch"
    // and the parallax stays on (the desktop default).
    expect(options.parallax).toBe(true);
    await waitFor(() => expect(onLive).toHaveBeenCalledWith(true));
  });

  it('does not touch WebGL when the browser has none', () => {
    webgl.available = false;
    const { container } = render(<AuthScene stage={STAGE} mode="auto" />);
    expect(rendererMock.instances).toHaveLength(0);
    expect(container.querySelector('[data-auth-scene-canvas]')).toBeInTheDocument();
  });

  it('goes static without starting when effects are off', async () => {
    render(<AuthScene stage={STAGE} mode="off" />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    expect(rendererMock.instances[0].calls).not.toContain('start');
  });

  it('stops drawing when the quality manager freezes the scene', async () => {
    const onLive = vi.fn();
    render(<AuthScene stage={STAGE} mode="auto" onLiveChange={onLive} />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    const instance = rendererMock.instances[0];
    await waitFor(() => expect(onLive).toHaveBeenCalledWith(true));

    // 15 fps for long enough to pass the warm-up and trip the static floor.
    let now = 0;
    for (let i = 0; i < 400; i += 1) {
      instance.frame(now);
      now += 1000 / 15;
    }
    await waitFor(() => expect(instance.calls).toContain('stop'));
    expect(onLive).toHaveBeenLastCalledWith(false);
  });

  it('switches to the still image when the WebGL context is lost', async () => {
    const onLive = vi.fn();
    render(<AuthScene stage={STAGE} mode="auto" onLiveChange={onLive} />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    const instance = rendererMock.instances[0];
    await waitFor(() => expect(onLive).toHaveBeenCalledWith(true));

    (instance.options.onContextLost as () => void)();
    await waitFor(() => expect(instance.calls).toContain('dispose'));
    expect(onLive).toHaveBeenLastCalledWith(false);
  });

  it('disposes the renderer on unmount', async () => {
    const { unmount } = render(<AuthScene stage={STAGE} mode="auto" />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    unmount();
    expect(rendererMock.instances[0].calls).toContain('dispose');
  });

  it('rebuilds the renderer when the effects mode changes', async () => {
    const { rerender } = render(<AuthScene stage={STAGE} mode="off" />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(1));
    rerender(<AuthScene stage={STAGE} mode="on" />);
    await waitFor(() => expect(rendererMock.instances).toHaveLength(2));
    expect(rendererMock.instances[0].calls).toContain('dispose');
    expect(rendererMock.instances[1].calls).toContain('start');
  });
});

describe('EffectsToggle', () => {
  it('marks the active option and reports a change', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<EffectsToggle mode="auto" onChange={onChange} />);

    expect(screen.getByRole('group', { name: 'Эффекты' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Авто' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Выкл' })).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByRole('button', { name: 'Выкл' }));
    expect(onChange).toHaveBeenCalledWith('off');
  });
});
