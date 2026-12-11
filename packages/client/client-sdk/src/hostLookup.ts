import {
  serverDescriptorReadSchema,
  takesEnvelopeHost,
  type ReceivedDescriptor,
} from "@beaconsgg/protocol-types";
import { isHostAt } from "./servers";
import { trimUrl } from "./transport";

/** How long the client uses what a server's descriptor said before it reads the descriptor again. */
const HOST_TTL_MS = 10 * 60_000;

/** How long it waits to ask again after a reply that was no descriptor. */
const NO_ANSWER_TTL_MS = 30_000;

/** What {@link hostLookup} needs of the client. */
export interface HostLookupDeps {
  /**
   * The body of the server's `/server/descriptor`, or `undefined` when the server refused or failed.
   * Throws a fault when the server can't be reached, and always settles: the calls that come
   * meanwhile wait for the same read.
   */
  readDescriptor(server: string): Promise<unknown>;
  now(): number;
}

/** What is known of one server. */
interface Known {
  /** The host to sign, or `undefined` for none. */
  host: string | undefined;
  /** Whether a descriptor said so, and not a reply that was none. */
  read: boolean;
  at: number;
}

/**
 * The `host` to sign into an op for a server, by the address the client calls (`doc/spec/identity.md`
 * §5.4). Every signed call asks, so the answer is kept for a while, and `verifyServer` fills it in
 * from the descriptor it has just read.
 */
export function hostLookup({ readDescriptor, now }: HostLookupDeps) {
  const known = new Map<string, Known>();
  const asking = new Map<string, Promise<Known>>();

  function keep(server: string, host: string | undefined, read: boolean): Known {
    const answer = { host, read, at: now() };
    known.set(trimUrl(server), answer);
    return answer;
  }

  /**
   * Keep what `descriptor` says about the server called at `server`. Its signature plays no part:
   * the address decides whether the name can be signed, and a copied descriptor has another's name.
   */
  function learn(
    server: string,
    descriptor: Pick<ReceivedDescriptor, "host" | "capabilities">,
  ): Known {
    const signed = takesEnvelopeHost(descriptor.capabilities) && isHostAt(descriptor.host, server);
    return keep(server, signed ? descriptor.host : undefined, true);
  }

  async function ask(server: string): Promise<Known> {
    const read = serverDescriptorReadSchema.safeParse(await readDescriptor(server));
    // Without a descriptor the op goes out with no host, and gets the server's own word on what is
    // wrong.
    return read.success ? learn(server, read.data) : keep(server, undefined, false);
  }

  /** What is known of `server`, read when nothing is or when that is too old. */
  function look(server: string): Promise<Known> {
    const key = trimUrl(server);
    const held = known.get(key);
    if (held !== undefined) {
      const age = now() - held.at;
      // A clock set back gives a negative age, which says nothing.
      if (age >= 0 && age < (held.read ? HOST_TTL_MS : NO_ANSWER_TTL_MS)) {
        return Promise.resolve(held);
      }
    }
    const pending = asking.get(key) ?? ask(server).finally(() => asking.delete(key));
    asking.set(key, pending);
    return pending;
  }

  return {
    learn,
    /**
     * The host to sign for `server`, or `undefined` when the server doesn't take one or names
     * another address.
     *
     * @throws A fault when the server can't be reached, as the op's own request would.
     */
    async hostFor(server: string): Promise<string | undefined> {
      return (await look(server)).host;
    },
    /**
     * Ask `server` again after it refused an op signed for `host`, and give what to sign instead.
     * Nothing when the descriptor still says the same or can't be read, so the refusal stands.
     */
    async changedFrom(
      server: string,
      host: string | undefined,
    ): Promise<{ host: string | undefined } | undefined> {
      known.delete(trimUrl(server));
      const answer = await look(server).catch(() => undefined);
      return answer?.read === true && answer.host !== host ? { host: answer.host } : undefined;
    },
  };
}
