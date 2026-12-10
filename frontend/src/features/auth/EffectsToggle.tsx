/**
 * «Эффекты» switch of the auth screen (step 3c.7b-4, PORT_PLAN §4.1).
 *
 * Auto / On / Off, persisted by `scene/effects.ts`. Kept out of AuthScene on
 * purpose: it must render (and be clickable) even in the moment before the
 * lazy three.js chunk arrives.
 */
import { AUTH_EFFECTS_LABELS, type EffectsMode } from './scene/quality';

const OPTIONS: EffectsMode[] = ['auto', 'on', 'off'];

export function EffectsToggle({
  mode,
  onChange,
}: {
  mode: EffectsMode;
  onChange: (mode: EffectsMode) => void;
}) {
  return (
    <div className="auth-effects">
      <span className="auth-effects-label" id="auth-effects-label">
        Эффекты
      </span>
      <div className="auth-effects-group" role="group" aria-labelledby="auth-effects-label">
        {OPTIONS.map((option) => (
          <button
            key={option}
            type="button"
            className={
              'auth-effects-option' + (mode === option ? ' auth-effects-option-active' : '')
            }
            aria-pressed={mode === option}
            onClick={() => onChange(option)}
          >
            {AUTH_EFFECTS_LABELS[option]}
          </button>
        ))}
      </div>
    </div>
  );
}
