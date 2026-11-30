import type { Runtime } from "./core";
import { runtime as preview } from "./demo";
import { type HostActionReceipt, hostReceiptPath } from "./host-attempt-receipt";
import { modelPrecondition } from "./model-precondition";

type Model = {
  name: string;
  version: string;
  generation?: string;
  operations: Runtime["catalog"];
};

export interface ChannelClient {
  describe(options?: { bindGeneration?: boolean }): Promise<Model>;
  currentGeneration?(signal: AbortSignal): Promise<string | undefined>;
  hostReceipt?(operation: string, requestKey: string): Promise<HostActionReceipt | null>;
  invoke(name: string, args: unknown): ReturnType<Runtime["invoke"]>;
}

const unknownOutcome = () =>
  new Error("Action response unavailable. Check the record before retrying.");

export function channelClient(environment = process.env): ChannelClient {
  const server = environment.LINCHKIT_URL;
  const token = environment.LINCHKIT_TOKEN;
  if (!server) {
    if (token) throw new Error("LINCHKIT_URL is required when providing LINCHKIT_TOKEN");
    return {
      async describe() {
        return { name: preview.name, version: preview.version, operations: preview.catalog };
      },
      invoke: preview.invoke,
    };
  }
  const url = httpOrigin(server);
  if (!token) throw new Error("LINCHKIT_TOKEN is required when connecting to a server");

  let precondition: Record<string, string> | undefined;
  async function request(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const response = await fetch(new URL(path, url), {
      ...init,
      headers,
      redirect: "error",
      signal: init?.signal
        ? AbortSignal.any([init.signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
    });
    return response;
  }
  return {
    async describe({ bindGeneration = true } = {}) {
      const response = await request("/api/model");
      if (response.status === 401 || response.status === 403) {
        throw new Error("LinchKit rejected this credential or request");
      }
      if (!response.ok) throw new Error("LinchKit model could not be loaded");
      const model = (await response.json()) as Model;
      if (bindGeneration) precondition = modelPrecondition(model);
      return model;
    },
    async currentGeneration(signal) {
      const response = await request("/api/model/version", { signal, cache: "no-store" });
      if (response.status === 401 || response.status === 403) return undefined;
      if (!response.ok) throw new Error("Unable to check the current model");
      return (await response.json()).generation;
    },
    async hostReceipt(operation, key) {
      const response = await request(hostReceiptPath(operation, key));
      if (response.status === 404) return null;
      if (response.status === 401 || response.status === 403)
        throw new Error("LinchKit rejected this credential or request");
      if (!response.ok) throw new Error("Host action receipt could not be loaded");
      return (await response.json()) as HostActionReceipt;
    },
    async invoke(name, args) {
      const response = await request(`/api/actions/${encodeURIComponent(name)}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...precondition,
        },
        body: JSON.stringify(args ?? {}),
      }).catch(() => {
        throw unknownOutcome();
      });
      if (response.status === 401 || response.status === 403 || response.status >= 500) {
        const failure = await response.json().catch(() => null);
        if (failure?.ok === false) {
          if (response.status === 403 && failure.error === "host_access_denied")
            return { ok: false, error: "host_access_denied" };
          if (response.status >= 500) {
            if (failure.error === "host_outcome_unverified")
              return { ok: false, error: "host_outcome_unverified" };
            if (failure.error === "host_unavailable")
              return { ok: false, error: "host_unavailable" };
            if (response.status === 500 && failure.error === "invalid_output")
              return { ok: false, error: "invalid_output" };
          }
        }
        if (response.status < 500) throw new Error("LinchKit rejected this credential or request");
        throw unknownOutcome();
      }
      const result = await response.json().catch(() => null);
      if (typeof result?.ok !== "boolean") throw unknownOutcome();
      return result as Awaited<ReturnType<Runtime["invoke"]>>;
    },
  };
}

export function httpOrigin(address: string): URL {
  const url = new URL(address);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  ) {
    throw new Error("Expected an HTTPS origin or a local loopback HTTP origin");
  }
  return url;
}
