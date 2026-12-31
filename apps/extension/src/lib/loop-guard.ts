// Browser events can arrive either side of the WebExtension promise. Serialize
// them behind the current cycle so creates/removes see committed mappings.
let tail = Promise.resolve();

export function serialize<T>(task: () => Promise<T>): Promise<T> {
  const result = tail.then(task);
  tail = result.then(() => {}, () => {});
  return result;
}

// Updates and moves retain their mapping. Consume only the matching event,
// never every user edit to a recently synchronized node.
const expected = new Map<string, ((value: unknown) => boolean)[]>();

export async function expectEvent<T>(
  key: string,
  matches: (value: T) => boolean,
  write: () => Promise<unknown>,
): Promise<void> {
  const list = expected.get(key) ?? [];
  const check = (value: unknown) => matches(value as T);
  list.push(check);
  expected.set(key, list);
  try {
    await write();
  } catch (error) {
    const index = list.indexOf(check);
    if (index >= 0) list.splice(index, 1);
    throw error;
  }
}

export function consumeEvent(key: string, value: unknown): boolean {
  const list = expected.get(key);
  if (!list) return false;
  const index = list.findIndex((matches) => matches(value));
  if (index < 0) return false;
  list.splice(index, 1);
  if (!list.length) expected.delete(key);
  return true;
}

export function resetAppliedTracking(): void {
  expected.clear();
}
