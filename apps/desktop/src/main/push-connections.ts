import { NotetakerError } from "@notetaker/core";
import type { PushConnection } from "@notetaker/protocol";
import type { PushTarget, SecretStore } from "./secrets.js";

/** Checks a connection with the other side and says what it reaches. */
export type VerifyConnection = (conn: PushConnection) => Promise<{ target: PushTarget }>;

/** One integration that is connected by pasting a code from the other app. */
export interface Connectable {
  id: string;
  /** Turns the pasted code into a connection; throws INTEGRATION_CODE_INVALID. */
  parseCode(code: string): PushConnection;
}

/**
 * Connections of push integrations (dualityheart): the code the user pastes
 * is parsed, checked against the other side, then stored with safeStorage
 * (rule 9). Keeps a synchronous view of which are connected, because
 * `Integration.accepts` is synchronous. Call `load()` once at startup.
 */
export class PushConnections {
  private readonly byId: Map<string, Connectable>;
  private targets = new Map<string, PushTarget>();

  constructor(
    private readonly secrets: SecretStore,
    private readonly verify: VerifyConnection,
    connectables: readonly Connectable[],
  ) {
    this.byId = new Map(connectables.map((c) => [c.id, c]));
  }

  async load(): Promise<void> {
    const stored = await this.secrets.pushTargets();
    this.targets = new Map(Object.entries(stored).filter(([id]) => this.byId.has(id)));
  }

  isConnectable(id: string): boolean {
    return this.byId.has(id);
  }

  isConnected(id: string): boolean {
    return this.targets.has(id);
  }

  target(id: string): PushTarget | null {
    return this.targets.get(id) ?? null;
  }

  connection(id: string): Promise<PushConnection | undefined> {
    return this.isConnected(id) ? this.secrets.pushConnection(id) : Promise.resolve(undefined);
  }

  /** Throws INTEGRATION_UNKNOWN, INTEGRATION_CODE_INVALID, INTEGRATION_REJECTED
   *  (the other side refused the token), INTEGRATION_FAILED (unreachable) or
   *  SECRETS_UNAVAILABLE. Nothing is stored unless the check passed. */
  async connect(id: string, code: string): Promise<PushTarget> {
    const connectable = this.byId.get(id);
    if (!connectable) throw new NotetakerError("INTEGRATION_UNKNOWN");
    const conn = connectable.parseCode(code);
    const { target } = await this.verify(conn);
    if (!(await this.secrets.setPushConnection(id, conn, target))) throw new NotetakerError("SECRETS_UNAVAILABLE");
    this.targets.set(id, target);
    return target;
  }

  async disconnect(id: string): Promise<void> {
    if (!this.byId.has(id)) throw new NotetakerError("INTEGRATION_UNKNOWN");
    await this.secrets.clearPushConnection(id);
    this.targets.delete(id);
  }
}
