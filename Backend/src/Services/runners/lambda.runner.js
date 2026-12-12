
import { getUptimeRunnerTimeoutMs } from "../../config/uptime.config.js";

const getSafeEndpointHost = (endpoint) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid-url";
  }
};

/**
 * Executes a batch of uptime monitor checks against an AWS Lambda Function URL.
 *
 * Resolution priority:
 *  - Endpoint: `config.url` -> `process.env[config.urlEnv]` -> `process.env.UPTIME_LAMBDA_URL`
 *  - Secret:   `process.env[config.secretEnv || "UPTIME_LAMBDA_SECRET"]`
 *
 * Secrets are never stored in the database; `config.secretEnv` stores only the
 * environment variable name holding the shared secret token.
 */
export const runLambdaBatch = async (monitors, config = {}) => {
  if (!Array.isArray(monitors) || monitors.length === 0) {
    return [];
  }

  let endpoint = null;
  if (typeof config?.url === "string" && config.url.trim()) {
    endpoint = config.url.trim();
  } else if (typeof config?.urlEnv === "string" && config.urlEnv.trim()) {
    const urlEnvName = config.urlEnv.trim();
    endpoint = process.env[urlEnvName] || null;
    if (!endpoint) {
      throw new Error(
        `Lambda runner misconfigured: URL env var '${urlEnvName}' is not defined`
      );
    }
  } else {
    endpoint = process.env.UPTIME_LAMBDA_URL || null;
  }

  if (!endpoint) {
    throw new Error(
      "Lambda runner misconfigured: 'config.url' or UPTIME_LAMBDA_URL env var is required"
    );
  }

  const secretEnvName =
    typeof config?.secretEnv === "string" && config.secretEnv.trim()
      ? config.secretEnv.trim()
      : "UPTIME_LAMBDA_SECRET";
  const secret = process.env[secretEnvName];

  if (!secret) {
    throw new Error(
      `Lambda runner misconfigured: secret env var '${secretEnvName}' is not defined`
    );
  }

  const endpointHost = getSafeEndpointHost(endpoint);

  try {
    const timeoutMs = getUptimeRunnerTimeoutMs();

    console.warn(
  JSON.stringify({
    event: "uptime.lambda_invoke_start",
    endpointHost,
    region: config?.region || null,
    monitorsInBatch: monitors.length,
  })
);

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-runner-secret": secret,
      },
      body: JSON.stringify({
        monitors: monitors.map(({ id, url }) => ({ id, url })),
      }),
      signal: AbortSignal.timeout(timeoutMs),

      
    });

    

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `Lambda runner (${endpointHost}) failed: HTTP ${response.status}${
          errorText ? ` - ${errorText.slice(0, 200)}` : ""
        }`
      );
    }

    let data;
    try {
      data = await response.json();
    } catch (parseErr) {
      throw new Error(
        `Failed to parse Lambda runner (${endpointHost}) JSON response: ${parseErr.message}`
      );
    }

    const results = Array.isArray(data) ? data : data?.results;

    if (!Array.isArray(results)) {
      throw new Error(
        `Invalid Lambda runner (${endpointHost}) response format: expected array or { results: [] }`
      );
    }

    return results;
  } catch (err) {
    const { name, message, stack, cause, code, errno, syscall, address, port } = err;

    console.error("Error in runLambdaBatch:", {
      endpointHost,
      region: config?.region || null,
      name,
      message,
      code,
      errno,
      syscall,
      address,
      port,
      cause,
      stack,
    });

    throw err;
  }
};

export default runLambdaBatch;
