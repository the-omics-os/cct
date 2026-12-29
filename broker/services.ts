// Registry of external programs that agents can use. Their only sign of life is their own heartbeat.
import type { Service } from "../shared/types.ts";
import { Refused, all, iso, now, run } from "./db.ts";
import { type Body, optional, required } from "./http.ts";

const DOWN_AFTER_MS = 60_000;

export function registerService(body: Body): { registered: true } {
  run(`INSERT INTO services (id, name, type, url, status, metadata, registered_at, last_health)
       VALUES (:id, :name, :type, :url, 'healthy', :metadata, :time, :time)
       ON CONFLICT(id) DO UPDATE SET name = :name, type = :type, url = :url, status = 'healthy', metadata = :metadata, last_health = :time`, {
    id: required(body, "id", "string"), name: required(body, "name", "string"), type: required(body, "type", "string"),
    url: optional(body, "url", "string") ?? null, metadata: optional(body, "metadata", "string") ?? "{}", time: iso(),
  });
  return { registered: true };
}

export function serviceHeartbeat(body: Body): { acknowledged: true } {
  const known = run("UPDATE services SET status = ?, metadata = COALESCE(?, metadata), last_health = ? WHERE id = ?",
    optional(body, "status", "string") ?? "healthy", optional(body, "metadata", "string") || null, iso(), required(body, "id", "string"));
  if (!known) throw new Refused("not_found", "service not registered");
  return { acknowledged: true };
}

/** A silent service is shown as down. That is computed here and never stored. */
export function listServices(): Service[] {
  return all<Service>("SELECT * FROM services")
    .map((service) => (now() - Date.parse(service.last_health) > DOWN_AFTER_MS ? { ...service, status: "down" } : service));
}
