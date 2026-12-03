import { FastifyInstance, FastifyRequest, RequestGenericInterface } from "fastify";
import { OTelLogger, OTelRequestSpan } from "../OTelContext";
import {
  NotificationsDataList,
  NotificationsDataAdd,
  NotificationsDataGet,
  NotificationsDataCount,
  NotificationsDataDelete,
  NotificationsDataDeleteAll,
  NotificationsDataSources,
  NotificationsDataUpdateRead,
  NotificationsDataUpdateReadAll,
  NotificationReadFilter,
} from "./NotificationsData";
import { AuthGetUserSession } from "../users/Auth";
import { ApiTokensValidate } from "../apitokens/ApiTokensData";
import { Notification } from "../model/Notification";
import { PushSendToAll } from "./PushService";
import { EmailEvaluateNotification } from "../emails/EmailService";
import { NotificationIngestRateLimit } from "./IngestRateLimit";

const logger = OTelLogger().createModuleLogger("NotificationsRoutes");
const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

// Long but legitimate reports (for example the daily Edsembli marks report)
// must be delivered in full, so the body cap leaves ample headroom while
// still bounding a single notification.
export const MAX_NOTIFICATION_BODY_BYTES = 256 * 1024;

function getBearerToken(header: string | undefined): string | undefined {
  return header?.match(/^Bearer\s+(\S+)$/i)?.[1];
}

function parsePagination(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^-?\d+$/.test(value)) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}

interface NotificationFilters {
  source: string;
  read: NotificationReadFilter;
  severity: string;
  q: string;
}

type NormalizedFilters =
  | { status: "ok"; filters: NotificationFilters }
  | { status: "error"; error: string };

/**
 * Fastify parses repeated query keys (e.g. ?q=a&q=b) as arrays, which would
 * otherwise throw on .trim() or reach the SQL bind as an array. Reject them
 * with a 400 instead of failing with a 500.
 */
function NormalizeNotificationFilters(query: {
  source?: unknown;
  read?: unknown;
  severity?: unknown;
  q?: unknown;
}): NormalizedFilters {
  const values: Record<"source" | "read" | "severity" | "q", string> = {
    source: "",
    read: "",
    severity: "",
    q: "",
  };
  for (const param of ["source", "read", "severity", "q"] as const) {
    const value = query[param];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      return { status: "error", error: `Invalid: ${param}` };
    }
    values[param] = value.trim();
  }
  const read: NotificationReadFilter =
    values.read === "unread" || values.read === "read" ? values.read : "all";
  return {
    status: "ok",
    filters: {
      source: values.source,
      read,
      severity: values.severity,
      q: values.q,
    },
  };
}

export function NormalizeNotificationData(data: unknown): string | undefined {
  if (data === undefined) {
    return "{}";
  }
  let value: unknown = data;
  if (typeof data === "string") {
    try {
      value = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return JSON.stringify(value);
}

/**
 * Accept the request when it carries a valid API token (Authorization: Bearer).
 * Used as a fallback on read-only routes, which stay open to both user
 * sessions and API tokens.
 */
async function IsApiTokenAuthorized(req: FastifyRequest): Promise<boolean> {
  const token = getBearerToken(req.headers.authorization);
  if (!token) return false;
  return ApiTokensValidate(OTelRequestSpan(req), token);
}

export class NotificationsRoutes {
  public async getRoutes(fastify: FastifyInstance): Promise<void> {
    // List notifications (requires user session or API token)
    interface GetNotifications extends RequestGenericInterface {
      Querystring: {
        limit?: string;
        offset?: string;
        source?: unknown;
        read?: unknown;
        severity?: unknown;
        q?: unknown;
      };
    }
    fastify.get<GetNotifications>("/", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated && !(await IsApiTokenAuthorized(req))) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const normalized = NormalizeNotificationFilters(req.query);
      if (normalized.status === "error") {
        return res.status(400).send({ error: normalized.error });
      }
      const { source, read, severity, q } = normalized.filters;
      const limit = Math.min(
        200,
        Math.max(1, parsePagination(req.query.limit, 50)),
      );
      const offset = Math.max(0, parsePagination(req.query.offset, 0));
      const [notifications, total] = await Promise.all([
        NotificationsDataList(
          OTelRequestSpan(req),
          limit,
          offset,
          source,
          read,
          severity,
          q,
        ),
        NotificationsDataCount(
          OTelRequestSpan(req),
          source,
          read,
          severity,
          q,
        ),
      ]);
      return res.status(200).send({ notifications, total });
    });

    // Lightweight unread count for the navigation badge (requires user session
    // or API token). Registered as a static route so it never falls through to
    // the /:id handler, and costs one COUNT query instead of List+Count.
    fastify.get("/unread-count", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated && !(await IsApiTokenAuthorized(req))) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const total = await NotificationsDataCount(
        OTelRequestSpan(req),
        "",
        "unread",
      );
      return res.status(200).send({ total });
    });

    // List distinct notification sources with per-source unread counts
    // (requires user session or API token)
    fastify.get("/sources", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated && !(await IsApiTokenAuthorized(req))) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const rows = await NotificationsDataSources(OTelRequestSpan(req));
      return res.status(200).send({
        sources: rows.map((row) => row.source),
        unreadCounts: Object.fromEntries(rows.map((row) => [row.source, row.unread])),
      });
    });

    // Create notification via API (requires API token)
    interface PostNotification extends RequestGenericInterface {
      Body: {
        title?: unknown;
        body?: unknown;
        source?: unknown;
        severity?: unknown;
        data?: unknown;
      };
    }
    fastify.post<PostNotification>("/", async (req, res) => {
      // Validate API token from Authorization header
      const token = getBearerToken(req.headers.authorization);
      if (!token) {
        return res.status(401).send({ error: "Missing API token" });
      }
      const isValid = await ApiTokensValidate(OTelRequestSpan(req), token);
      if (!isValid) {
        return res.status(401).send({ error: "Invalid API token" });
      }
      if (!NotificationIngestRateLimit(token)) {
        return res
          .header("Retry-After", "60")
          .status(429)
          .send({ error: "Too many notifications" });
      }

      const body = req.body;
      const title = body?.title;
      if (
        typeof title !== "string" ||
        title.trim() === "" ||
        title.length > 1000
      ) {
        return res.status(400).send({ error: "Invalid: title" });
      }
      const textBody = body.body === undefined ? "" : body.body;
      if (typeof textBody !== "string") {
        return res.status(400).send({ error: "Invalid: body" });
      }
      if (Buffer.byteLength(textBody, "utf8") > MAX_NOTIFICATION_BODY_BYTES) {
        return res.status(400).send({ error: "Invalid: body exceeds 256 KB" });
      }
      const source = body.source === undefined ? "api" : body.source;
      if (
        typeof source !== "string" ||
        source.trim() === "" ||
        source.length > 200
      ) {
        return res.status(400).send({ error: "Invalid: source" });
      }
      const severity = body.severity === undefined ? "info" : body.severity;
      if (
        typeof severity !== "string" ||
        severity.trim() === "" ||
        severity.length > 20
      ) {
        return res.status(400).send({ error: "Invalid: severity" });
      }
      const data = NormalizeNotificationData(body.data);
      if (data === undefined) {
        return res.status(400).send({ error: "Invalid: data must be a JSON object" });
      }
      if (Buffer.byteLength(data, "utf8") > 4 * 1024) {
        return res.status(400).send({ error: "Invalid: data exceeds 4 KB" });
      }

      const notification = new Notification();
      notification.title = title;
      notification.body = textBody;
      notification.source = source;
      notification.severity = severity;
      notification.data = data;

      const created = await NotificationsDataAdd(
        OTelRequestSpan(req),
        notification,
      );

      // Send push notifications to all subscribed users
      try {
        await PushSendToAll(created);
      } catch (error) {
        // Push failure should not fail the API response
        logger.error(
          "Push notification fan-out failed",
          toError(error),
          OTelRequestSpan(req),
        );
      }

      // Email the recipients of matching rules
      try {
        await EmailEvaluateNotification(OTelRequestSpan(req), created);
      } catch (error) {
        // Rule evaluation failure should not fail the API response
        logger.error(
          "Email rule evaluation failed",
          toError(error),
          OTelRequestSpan(req),
        );
      }

      return res.status(201).send(created);
    });

    // Get a single notification (requires user session or API token)
    interface GetNotification extends RequestGenericInterface {
      Params: {
        id: string;
      };
    }
    fastify.get<GetNotification>("/:id", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated && !(await IsApiTokenAuthorized(req))) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const notification = await NotificationsDataGet(
        OTelRequestSpan(req),
        req.params.id,
      );
      if (!notification) {
        return res.status(404).send({ error: "Notification not found" });
      }
      return res.status(200).send(notification);
    });

    // Delete a single notification (requires user auth)
    interface DeleteNotification extends RequestGenericInterface {
      Params: {
        id: string;
      };
    }
    fastify.delete<DeleteNotification>("/:id", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const deleted = await NotificationsDataDelete(
        OTelRequestSpan(req),
        req.params.id,
      );
      if (!deleted) {
        return res.status(404).send({ error: "Notification not found" });
      }
      return res.status(200).send({ success: true });
    });

    // Update the read state of a notification (requires user auth)
    interface PutNotificationRead extends RequestGenericInterface {
      Params: {
        id: string;
      };
      Body: {
        read: boolean;
      };
    }
    fastify.put<PutNotificationRead>("/:id/read", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const read = req.body?.read;
      if (typeof read !== "boolean") {
        return res.status(400).send({ error: "Missing: read" });
      }
      const updated = await NotificationsDataUpdateRead(
        OTelRequestSpan(req),
        req.params.id,
        read,
      );
      if (!updated) {
        return res.status(404).send({ error: "Notification not found" });
      }
      return res.status(200).send({ success: true });
    });

    // Mark all notifications matching the filters as read (requires user auth)
    interface PutNotificationsReadAll extends RequestGenericInterface {
      Querystring: {
        source?: unknown;
        read?: unknown;
        severity?: unknown;
        q?: unknown;
      };
    }
    fastify.put<PutNotificationsReadAll>("/read-all", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const normalized = NormalizeNotificationFilters(req.query);
      if (normalized.status === "error") {
        return res.status(400).send({ error: normalized.error });
      }
      const { source, read, severity, q } = normalized.filters;
      const updated = await NotificationsDataUpdateReadAll(
        OTelRequestSpan(req),
        source,
        read,
        severity,
        q,
      );
      return res.status(200).send({ success: true, updated });
    });

    // Delete all notifications matching the filters (requires user auth)
    interface DeleteNotificationsAll extends RequestGenericInterface {
      Querystring: {
        source?: unknown;
        read?: unknown;
        severity?: unknown;
        q?: unknown;
      };
    }
    fastify.delete<DeleteNotificationsAll>("/", async (req, res) => {
      const userSession = await AuthGetUserSession(req);
      if (!userSession.isAuthenticated) {
        return res.status(401).send({ error: "Access Denied" });
      }
      const normalized = NormalizeNotificationFilters(req.query);
      if (normalized.status === "error") {
        return res.status(400).send({ error: normalized.error });
      }
      const { source, read, severity, q } = normalized.filters;
      const count = await NotificationsDataDeleteAll(
        OTelRequestSpan(req),
        source,
        read,
        severity,
        q,
      );
      return res.status(200).send({ success: true, deleted: count });
    });
  }
}
