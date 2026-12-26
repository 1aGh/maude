// client/v2/inspector/instance-strip.jsx — under the name of an object that comes from a component drawn more than
// once: what a change here reaches.
//
//   the instance itself   "Instance of Card" · [This one | All 3]   — This one unless the person says otherwise
//   a layer inside it     "Part of Card. Changes show in all 3."
//   both                  Detach: this one becomes its own component
//
// Before, the answer was one row at the bottom of Advanced, and a colour picked for one card painted every card.

import { Segmented } from '../../inspector-controls.jsx';
import { useInstanceScope, changeAll } from './instance-scope.js';

export function InstanceStrip({ el, editable, onDetach }) {
  const { scope, all } = useInstanceScope();
  if (!el?.id || !scope || scope.reason !== 'component' || !scope.componentName) return null;
  const n = scope.affects;
  return (
    <div className="insp-instance" data-testid="insp-instance">
      <p className="insp-instance-line">
        {n < 2 ? (
          <>
            Component <strong>{scope.componentName}</strong>. ⌘D makes an instance.
          </>
        ) : scope.root ? (
          <>
            Instance of <strong>{scope.componentName}</strong>
          </>
        ) : (
          <>
            Part of <strong>{scope.componentName}</strong>. Its look changes in all {n}, its words
            only here.
          </>
        )}
      </p>
      {editable && n > 1 ? (
        <div className="insp-instance-acts">
          {scope.root ? (
            <Segmented
              ariaLabel="Changes go to"
              value={all ? 'all' : 'one'}
              onChange={(v) => changeAll(v === 'all')}
              options={[
                { value: 'one', label: 'This one', title: 'Changes stay on this instance' },
                {
                  value: 'all',
                  label: `All ${n}`,
                  title: `Changes go to every ${scope.componentName}`,
                },
              ]}
            />
          ) : null}
          {onDetach ? (
            <button
              type="button"
              className="btn btn--sm insp-btn"
              data-testid="insp-instance-detach"
              title={`Make this one its own component. It stops following ${scope.componentName}.`}
              onClick={() => onDetach(el.id, el.index, el.artboardId)}
            >
              Detach
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
