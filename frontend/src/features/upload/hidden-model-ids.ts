/**
 * The model ids the current client is still working on (step 5.3). While a
 * file is in the upload queue its Pending model row is hidden from the
 * library list: the queue row is the only widget for that model, so the
 * list must not render a second, flickering «Ожидание загрузки» card.
 *
 * A tiny shared store (no React dependency): the UploadPanel publishes the
 * queue's current set, the LibraryPage subscribes and filters the list with
 * it. The set is empty before the create step answers (no id yet) and again
 * once the row settles; the list is invalidated on settle, so the model
 * appears (or not) in the same refetch.
 */

type HiddenIdsListener = () => void;

export const hiddenModelIds = {
  EMPTY: new Set<string>(),
  current: new Set<string>(),
  listeners: new Set<HiddenIdsListener>(),

  /** Replaces the hidden set; no-op when the contents do not change. */
  set(ids: ReadonlySet<string>): void {
    if (sameSet(this.current, ids)) {
      return;
    }
    this.current = new Set(ids);
    this.listeners.forEach((listener) => listener());
  },

  subscribe(listener: HiddenIdsListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  },
};

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) {
    return true;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}
