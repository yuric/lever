/**
 * OpenRouter's key endpoint, `GET /api/v1/key` with the key as a bearer token: whether OpenRouter accepts the key, and
 * how much credit it has used against its own limit. It is the one direct provider call Lever makes, and it is only
 * ever made with an OpenRouter API key, which is what the endpoint is for; no subscription token is sent anywhere.
 * Usage reads the credits of the OpenRouter key connected in OpenCode itself here.
 *
 * Adapted from Leverage (MIT): its OpenRouter key check and reader (TokenReaders.swift). Response fields follow
 * OpenRouter's API reference for "Get current API key".
 */
export * as OpenRouterKey from "./key.js"

import { clip, isObj, type Obj } from "../connector/util.js"

/** OpenRouter's API root. Only tests pass another (a local stand-in); nothing a user sets can move it. */
const BASE_URL = "https://openrouter.ai/api/v1"

export type Answer =
  /** HTTP 200 with the key's `data` object. */
  | { readonly type: "ok"; readonly data: Obj }
  /** OpenRouter refused the key itself. */
  | { readonly type: "refused"; readonly status: 401 | 403 }
  /** Could not find out: offline, timed out, rate limited, a 5xx, a redirect, or an answer without the key's data. */
  | { readonly type: "failed"; readonly detail: string }

export async function read(key: string, options: { readonly baseURL?: string; readonly timeoutMs: number }): Promise<Answer> {
  const signal = AbortSignal.timeout(options.timeoutMs)
  const timedOut = { type: "failed", detail: `OpenRouter did not answer within ${options.timeoutMs / 1000}s` } as const
  const response = await fetch(`${options.baseURL ?? BASE_URL}/key`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    // The key goes to this one URL, never to wherever a redirect points: a 3xx is a failed answer like any other.
    redirect: "manual",
    signal,
  }).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
  if (response instanceof Error) return signal.aborted ? timedOut : failed(`could not reach OpenRouter: ${clip(response.message, 160)}`)
  if (response.status === 401 || response.status === 403) return { type: "refused", status: response.status }
  if (!response.ok) return failed(`OpenRouter answered HTTP ${response.status}`)
  const body: unknown = await response.json().catch(() => undefined)
  if (signal.aborted) return timedOut
  const data = isObj(body) ? body.data : undefined
  return isObj(data) ? { type: "ok", data } : failed("OpenRouter's answer did not describe the key")
}

const failed = (detail: string) => ({ type: "failed", detail }) as const
