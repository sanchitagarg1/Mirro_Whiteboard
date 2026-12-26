import { useState, useSyncExternalStore } from 'react';
import type { CanvasHandle } from '../canvas/BoardCanvas';
import type { PresenceFeatures } from './presence-features';
import { REACTIONS } from './presence-features';

/**
 * On the canvas: who is being followed (with Stop), reactions floating up where they were sent, and the bar to send
 * one (section 6, extra). Everyone on the board can react and follow, viewers included: it is presence, not an edit.
 */
export function PresenceOverlay({ features, canvas }: { features: PresenceFeatures; canvas: CanvasHandle }) {
  const { following, summonedBy, reactions } = useSyncExternalStore(features.subscribe, features.getSnapshot);
  useSyncExternalStore(canvas.view.subscribeCamera, canvas.view.getCamera);
  const [choosing, setChoosing] = useState(false); // phones: the reactions fold into one button
  return (
    <>
      {following && (
        <div className="following" role="status" data-testid="following" style={{ borderColor: following.color }}>
          <span className="following-dot" style={{ background: following.color }} aria-hidden="true" />
          <span className="following-text">
            {summonedBy
              ? `${summonedBy} brought everyone here. Following ${following.name}.`
              : `Following ${following.name}`}
          </span>
          <button type="button" className="button compact" onClick={() => features.follow(null)}>
            Stop
          </button>
        </div>
      )}
      <div className="reactions" aria-live="polite">
        {reactions.map((reaction) => {
          const at = canvas.view.toScreenPoint({ x: reaction.x, y: reaction.y });
          return (
            <span
              key={reaction.key}
              className="reaction"
              style={{ left: at.x, top: at.y }}
              data-testid="reaction"
              title={reaction.name}
            >
              <span className="reaction-emoji">{reaction.emoji}</span>
              <span className="reaction-name" style={{ background: reaction.color }}>
                {reaction.name}
              </span>
            </span>
          );
        })}
      </div>
      <fieldset className={`reaction-bar${choosing ? ' open' : ''}`} aria-label="React">
        <legend className="visually-hidden">React</legend>
        <button
          type="button"
          className="reaction-button reaction-toggle"
          aria-expanded={choosing}
          aria-label={choosing ? 'Hide reactions' : 'Show reactions'}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => setChoosing((open) => !open)}
        >
          {choosing ? '✕' : '🙂'}
        </button>
        {REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className="reaction-button"
            aria-label={`React ${emoji}`}
            data-testid={`react-${emoji}`}
            onMouseDown={(event) => event.preventDefault()} // keep the board's keyboard focus
            onClick={() => features.react(emoji)}
          >
            {emoji}
          </button>
        ))}
      </fieldset>
    </>
  );
}
