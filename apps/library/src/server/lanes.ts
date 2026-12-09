/**
 * Runs each client's writes one after another, so an undo always sees the journal entry of every write the
 * same client started before it.
 */
export class ClientLanes {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(clientId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(clientId) ?? Promise.resolve()).then(work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(clientId, tail);
    void tail.finally(() => {
      if (this.tails.get(clientId) === tail) this.tails.delete(clientId);
    });
    return next;
  }
}
