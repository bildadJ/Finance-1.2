const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff"
};

const makeId = () => crypto.randomUUID();

function json(data, status = 200, request, env) {
  const headers = new Headers(JSON_HEADERS);
  const origin = request?.headers.get("Origin");
  const allowed = (env?.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);

  if (origin && allowed.includes(origin)) {
    headers.set("access-control-allow-origin", origin);
    headers.set("access-control-allow-credentials", "true");
    headers.set("access-control-allow-methods", "GET,POST,PATCH,OPTIONS");
    headers.set("access-control-allow-headers", "Content-Type");
    headers.set("vary", "Origin");
  }

  return new Response(JSON.stringify(data), { status, headers });
}

function base64UrlDecode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return atob(padded);
}

function decodeJwtPart(value) {
  try {
    return JSON.parse(base64UrlDecode(value));
  } catch {
    throw new Error("Malformed access assertion");
  }
}

async function verifyAccessJwt(request, env) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw new Error("Access assertion missing");

  const teamDomain = String(env.CF_ACCESS_TEAM_DOMAIN || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "");
  const audience = String(env.CF_ACCESS_AUD || "").trim();

  if (!teamDomain || !audience) {
    throw new Error("Access configuration missing");
  }

  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Malformed access assertion");

  const header = decodeJwtPart(parts[0]);
  const claims = decodeJwtPart(parts[1]);

  if (header.alg !== "RS256" || !header.kid) {
    throw new Error("Unsupported access assertion");
  }

  const issuer = `https://${teamDomain}`;
  const now = Math.floor(Date.now() / 1000);
  const tokenAudiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];

  if (
    claims.iss !== issuer ||
    !tokenAudiences.includes(audience) ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= now ||
    (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now))
  ) {
    throw new Error("Invalid or expired access assertion");
  }

  const jwksResponse = await fetch(`${issuer}/cdn-cgi/access/certs`, {
    cf: { cacheTtl: 300, cacheEverything: true }
  });
  if (!jwksResponse.ok) throw new Error("Access identity verification unavailable");

  const jwks = await jwksResponse.json();
  const jwk = Array.isArray(jwks.keys)
    ? jwks.keys.find(key => key.kid === header.kid && key.kty === "RSA")
    : null;

  if (!jwk) throw new Error("Access signing key unavailable");

  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );

  const signature = Uint8Array.from(
    base64UrlDecode(parts[2]),
    character => character.charCodeAt(0)
  );
  const signedContent = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signature,
    signedContent
  );
  if (!valid) throw new Error("Invalid access signature");

  if (typeof claims.email !== "string" || !claims.email.includes("@")) {
    throw new Error("Identity email unavailable");
  }

  return {
    email: claims.email.trim().toLowerCase(),
    name: typeof claims.name === "string" && claims.name.trim()
      ? claims.name.trim()
      : claims.email.trim()
  };
}

async function getUser(db, email) {
  return db.prepare(
    `SELECT id, email, display_name, role, active
     FROM users
     WHERE email = ? AND active = 1`
  ).bind(email).first();
}

function can(role, allowedRoles) {
  return allowedRoles.includes(role);
}

function canReadRecord(user, record) {
  if (user.role === "owner" || user.role === "reviewer") return true;

  if (record.access_level === "highly_restricted") return false;

  // No partner identity/role exists in the current schema.
  // Partner-restricted records therefore remain owner/reviewer-only.
  if (record.access_level === "partner_restricted") return false;

  return ["public", "internal"].includes(record.access_level);
}

async function audit(db, actorEmail, eventType, objectType, objectId, outcome = "success", metadata = {}) {
  await db.prepare(
    `INSERT INTO audit_events
      (actor_email, event_type, object_type, object_id, outcome, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    actorEmail,
    eventType,
    objectType || null,
    objectId || null,
    outcome,
    JSON.stringify(metadata)
  ).run();
}

async function readJson(request) {
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > 200000) {
    throw new Error("Request body too large");
  }

  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 200000) {
    throw new Error("Request body too large");
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JSON body must be an object");
    }
    return parsed;
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function cleanText(value, maxLength, fieldName, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${fieldName} is required`);
    return null;
  }
  if (typeof value !== "string") throw new Error(`${fieldName} must be text`);
  const cleaned = value.trim();
  if (required && !cleaned) throw new Error(`${fieldName} is required`);
  if (cleaned.length > maxLength) throw new Error(`${fieldName} is too long`);
  return cleaned;
}

function slugify(value) {
  return value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 70) || "research";
}

function validDateOrNull(value, fieldName) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^\d{4}(-\d{2}){0,2}$/.test(value)) {
    throw new Error(`${fieldName} must use YYYY, YYYY-MM, or YYYY-MM-DD`);
  }
  return value;
}

async function requireRecord(db, id) {
  return db.prepare("SELECT * FROM research_records WHERE id = ?").bind(id).first();
}

async function handleApi(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const db = env.DB;

  if (!db) return json({ error: "Database service unavailable" }, 503, request, env);

  if (method === "GET" && path === "/api/me") {
    return json({
      email: user.email,
      name: user.display_name || user.email,
      role: user.role
    }, 200, request, env);
  }

  if (method === "GET" && path === "/api/health") {
    return json({
      service: "BlackVault Intelligence API",
      status: "online"
    }, 200, request, env);
  }

  if (method === "GET" && path === "/api/dashboard") {
    const [research, sources, series, queue, published] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS n FROM research_records").first(),
      db.prepare("SELECT COUNT(*) AS n FROM sources WHERE active = 1").first(),
      db.prepare("SELECT COUNT(*) AS n FROM series").first(),
      db.prepare("SELECT COUNT(*) AS n FROM research_records WHERE status = 'under_review'").first(),
      db.prepare("SELECT COUNT(*) AS n FROM research_records WHERE status = 'published'").first()
    ]);

    return json({
      research: research.n,
      sources: sources.n,
      series: series.n,
      review_queue: queue.n,
      published: published.n
    }, 200, request, env);
  }

  if (method === "GET" && path === "/api/research") {
    const result = await db.prepare(
      `SELECT id, document_code, slug, title, division, summary, status,
              access_level, author_email, reference_start, reference_end,
              current_version, created_at, updated_at
       FROM research_records
       ORDER BY updated_at DESC
       LIMIT 500`
    ).all();

    const records = (result.results || []).filter(record => canReadRecord(user, record));
    return json({ records }, 200, request, env);
  }

  if (method === "POST" && path === "/api/research") {
    if (!can(user.role, ["owner", "researcher", "editor"])) {
      return json({ error: "Insufficient permissions" }, 403, request, env);
    }

    const body = await readJson(request);
    const title = cleanText(body.title, 240, "title", true);
    const division = cleanText(body.division, 100, "division", true);
    const summary = cleanText(body.summary, 5000, "summary");
    const accessLevel = body.access_level || "internal";

    if (!["public", "partner_restricted", "internal", "highly_restricted"].includes(accessLevel)) {
      return json({ error: "Invalid access level" }, 400, request, env);
    }
    if (accessLevel === "highly_restricted" || accessLevel === "partner_restricted") {
      if (user.role !== "owner") {
        return json({ error: "Only an owner can create restricted records" }, 403, request, env);
      }
    }

    const referenceStart = validDateOrNull(body.reference_start, "reference_start");
    const referenceEnd = validDateOrNull(body.reference_end, "reference_end");
    const recordId = makeId();
    const documentCode = `BVI-${new Date().getUTCFullYear()}-${recordId.slice(0, 8).toUpperCase()}`;
    const slug = `${slugify(title)}-${recordId.slice(0, 8)}`;

    await db.batch([
      db.prepare(
        `INSERT INTO research_records
          (id, document_code, slug, title, division, summary, status, access_level,
           author_email, reference_start, reference_end, current_version)
         VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, 1)`
      ).bind(
        recordId, documentCode, slug, title, division, summary,
        accessLevel, user.email, referenceStart, referenceEnd
      ),
      db.prepare(
        `INSERT INTO research_versions
          (id, research_id, version_number, body_markdown, methodology, limitations, created_by_email)
         VALUES (?, ?, 1, '', '', '', ?)`
      ).bind(makeId(), recordId, user.email)
    ]);

    await audit(db, user.email, "research.create", "research_record", recordId, "success", {
      document_code: documentCode,
      access_level: accessLevel
    });

    return json({
      id: recordId,
      document_code: documentCode,
      slug,
      message: "Research record created"
    }, 201, request, env);
  }

  const researchMatch = path.match(/^\/api\/research\/([0-9a-f-]+)$/i);
  if (researchMatch && method === "GET") {
    const record = await requireRecord(db, researchMatch[1]);
    if (!record) return json({ error: "Record not found" }, 404, request, env);
    if (!canReadRecord(user, record)) {
      return json({ error: "You are not authorized to access this record" }, 403, request, env);
    }

    const versions = await db.prepare(
      `SELECT id, version_number, body_markdown, methodology, limitations,
              created_by_email, created_at
       FROM research_versions
       WHERE research_id = ?
       ORDER BY version_number DESC`
    ).bind(record.id).all();

    return json({ record, versions: versions.results || [] }, 200, request, env);
  }

  if (researchMatch && method === "PATCH") {
    const record = await requireRecord(db, researchMatch[1]);
    if (!record) return json({ error: "Record not found" }, 404, request, env);
    if (!canReadRecord(user, record)) {
      return json({ error: "You are not authorized to access this record" }, 403, request, env);
    }
    if (!can(user.role, ["owner", "researcher", "editor"])) {
      return json({ error: "Insufficient permissions" }, 403, request, env);
    }
    if (user.role !== "owner" && record.author_email !== user.email) {
      return json({ error: "You may only edit records you authored" }, 403, request, env);
    }

    const body = await readJson(request);
    const title = body.title === undefined ? record.title : cleanText(body.title, 240, "title", true);
    const division = body.division === undefined ? record.division : cleanText(body.division, 100, "division", true);
    const summary = body.summary === undefined ? record.summary : cleanText(body.summary, 5000, "summary");
    const referenceStart = body.reference_start === undefined
      ? record.reference_start
      : validDateOrNull(body.reference_start, "reference_start");
    const referenceEnd = body.reference_end === undefined
      ? record.reference_end
      : validDateOrNull(body.reference_end, "reference_end");

    if (body.access_level !== undefined && user.role !== "owner") {
      return json({ error: "Only an owner can change a record access level" }, 403, request, env);
    }
    const accessLevel = body.access_level === undefined ? record.access_level : body.access_level;
    if (!["public", "partner_restricted", "internal", "highly_restricted"].includes(accessLevel)) {
      return json({ error: "Invalid access level" }, 400, request, env);
    }

    let status = record.status;
    if (body.status !== undefined) {
      if (!["draft", "under_review"].includes(body.status)) {
        return json({ error: "Use the approval and publication endpoints for later workflow stages" }, 400, request, env);
      }
      if (body.status === "under_review" && !["draft", "under_review"].includes(record.status)) {
        return json({ error: "Invalid workflow transition" }, 400, request, env);
      }
      if (body.status === "under_review" && !can(user.role, ["owner", "researcher", "editor"])) {
        return json({ error: "Insufficient permissions" }, 403, request, env);
      }
      status = body.status;
    }

    await db.prepare(
      `UPDATE research_records
       SET title = ?, division = ?, summary = ?, access_level = ?,
           reference_start = ?, reference_end = ?, status = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    ).bind(
      title, division, summary, accessLevel,
      referenceStart, referenceEnd, status, record.id
    ).run();

    await audit(db, user.email, "research.update", "research_record", record.id, "success", {
      status,
      access_level: accessLevel
    });
    return json({ message: "Research record updated" }, 200, request, env);
  }

  const versionsMatch = path.match(/^\/api\/research\/([0-9a-f-]+)\/versions$/i);
  if (versionsMatch && method === "POST") {
    const record = await requireRecord(db, versionsMatch[1]);
    if (!record) return json({ error: "Record not found" }, 404, request, env);
    if (!canReadRecord(user, record)) {
      return json({ error: "You are not authorized to access this record" }, 403, request, env);
    }
    if (!can(user.role, ["owner", "researcher", "editor"]) ||
        (user.role !== "owner" && record.author_email !== user.email)) {
      return json({ error: "Insufficient permissions" }, 403, request, env);
    }
    if (["published", "archived"].includes(record.status)) {
      return json({ error: "Create a new research record to continue work on a published or archived item" }, 409, request, env);
    }

    const body = await readJson(request);
    const markdown = cleanText(body.body_markdown, 100000, "body_markdown") ?? "";
    const methodology = cleanText(body.methodology, 10000, "methodology") ?? "";
    const limitations = cleanText(body.limitations, 10000, "limitations") ?? "";
    const nextVersion = Number(record.current_version) + 1;

    await db.batch([
      db.prepare(
        `INSERT INTO research_versions
          (id, research_id, version_number, body_markdown, methodology, limitations, created_by_email)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(makeId(), record.id, nextVersion, markdown, methodology, limitations, user.email),
      db.prepare(
        `UPDATE research_records
         SET current_version = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(nextVersion, record.id)
    ]);

    await audit(db, user.email, "research.version.create", "research_record", record.id, "success", {
      version_number: nextVersion
    });
    return json({ message: "Research version created", version_number: nextVersion }, 201, request, env);
  }

  const approvalsMatch = path.match(/^\/api\/research\/([0-9a-f-]+)\/approvals$/i);
  if (approvalsMatch && method === "POST") {
    if (!can(user.role, ["owner", "reviewer"])) {
      return json({ error: "Only an owner or reviewer can submit formal approvals" }, 403, request, env);
    }

    const record = await requireRecord(db, approvalsMatch[1]);
    if (!record) return json({ error: "Record not found" }, 404, request, env);
    const body = await readJson(request);
    const reviewType = body.review_type;
    const decision = body.decision;
    const comments = cleanText(body.comments, 10000, "comments");

    if (!["technical", "evidence", "editorial", "final_release"].includes(reviewType)) {
      return json({ error: "Invalid review type" }, 400, request, env);
    }
    if (!["approved", "changes_requested", "rejected"].includes(decision)) {
      return json({ error: "Invalid approval decision" }, 400, request, env);
    }
    if (record.status !== "under_review") {
      return json({ error: "Only records under review can receive approvals" }, 409, request, env);
    }

    const version = await db.prepare(
      `SELECT id FROM research_versions
       WHERE research_id = ? AND version_number = ?`
    ).bind(record.id, record.current_version).first();

    if (!version) return json({ error: "Current research version not found" }, 409, request, env);

    await db.prepare(
      `INSERT INTO approvals
        (id, research_version_id, reviewer_email, review_type, decision, comments)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(makeId(), version.id, user.email, reviewType, decision, comments).run();

    if (reviewType === "final_release" && decision === "approved") {
      await db.prepare(
        `UPDATE research_records
         SET status = 'approved', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(record.id).run();
    } else if (decision === "changes_requested" || decision === "rejected") {
      await db.prepare(
        `UPDATE research_records
         SET status = 'draft', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(record.id).run();
    }

    await audit(db, user.email, "research.approval", "research_record", record.id, "success", {
      review_type: reviewType,
      decision
    });
    return json({ message: "Review decision recorded" }, 201, request, env);
  }

  const publishMatch = path.match(/^\/api\/research\/([0-9a-f-]+)\/publish$/i);
  if (publishMatch && method === "POST") {
    if (!can(user.role, ["owner", "publisher"])) {
      return json({ error: "Only an owner or publisher can publish research" }, 403, request, env);
    }

    const record = await requireRecord(db, publishMatch[1]);
    if (!record) return json({ error: "Record not found" }, 404, request, env);
    if (record.status !== "approved") {
      return json({ error: "Only approved research can be published" }, 409, request, env);
    }

    const body = await readJson(request);
    const audience = body.audience || "public";
    if (!["public", "partner_restricted"].includes(audience)) {
      return json({ error: "Invalid publication audience" }, 400, request, env);
    }
    if (audience === "partner_restricted" && user.role !== "owner") {
      return json({ error: "Only an owner can create partner-restricted publications" }, 403, request, env);
    }

    const version = await db.prepare(
      `SELECT id FROM research_versions
       WHERE research_id = ? AND version_number = ?`
    ).bind(record.id, record.current_version).first();
    if (!version) return json({ error: "Current research version not found" }, 409, request, env);

    const publicationId = makeId();
    const publicationSlug = `${record.slug}-${record.current_version}`;

    await db.batch([
      db.prepare(
        `INSERT INTO publications
          (id, research_version_id, slug, audience, published_at, published_by_email)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, ?)`
      ).bind(publicationId, version.id, publicationSlug, audience, user.email),
      db.prepare(
        `UPDATE research_records
         SET status = 'published', updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).bind(record.id)
    ]);

    await audit(db, user.email, "research.publish", "publication", publicationId, "success", {
      audience,
      slug: publicationSlug
    });

    return json({
      message: "Publication record created",
      publication_id: publicationId,
      slug: publicationSlug,
      audience
    }, 201, request, env);
  }

  if (method === "GET" && path === "/api/audit") {
    if (!can(user.role, ["owner", "reviewer"])) {
      return json({ error: "Insufficient permissions" }, 403, request, env);
    }
    const rows = await db.prepare(
      `SELECT actor_email, event_type, object_type, object_id, outcome,
              metadata_json, created_at
       FROM audit_events
       ORDER BY created_at DESC
       LIMIT 200`
    ).all();
    return json({ events: rows.results || [] }, 200, request, env);
  }

  return json({ error: "Not found" }, 404, request, env);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      const origin = request.headers.get("Origin");
      const allowed = (env.ALLOWED_ORIGINS || "")
        .split(",")
        .map(value => value.trim())
        .filter(Boolean);

      if (!origin || !allowed.includes(origin)) {
        return new Response(null, { status: 403 });
      }

      return json({}, 204, request, env);
    }

    if (!url.pathname.startsWith("/api/")) {
      return json({ error: "Not found" }, 404, request, env);
    }

    let identity;
    try {
      identity = await verifyAccessJwt(request, env);
    } catch {
      return json({ error: "Authentication required" }, 401, request, env);
    }

    if (!env.DB) {
      return json({ error: "Database service unavailable" }, 503, request, env);
    }

    let user;
    try {
      user = await getUser(env.DB, identity.email);
    } catch {
      return json({ error: "User directory unavailable" }, 503, request, env);
    }

    if (!user) {
      return json({ error: "Authenticated identity is not authorized for BlackVault" }, 403, request, env);
    }

    try {
      return await handleApi(request, env, user);
    } catch (error) {
      console.error("BlackVault Intelligence API error:", error);
      const message = error instanceof Error ? error.message : "Request failed";
      const clientError = [
        "Request body too large",
        "Invalid JSON body",
        "JSON body must be an object"
      ].includes(message) ||
        / is required$| must be text$| is too long$| must use /.test(message);

      return json(
        { error: clientError ? message : "Request could not be completed" },
        clientError ? 400 : 500,
        request,
        env
      );
    }
  }
};
