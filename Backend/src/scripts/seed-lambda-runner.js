import { prisma } from "../config/db.prismaSQL.js";

/**
 * Extracts AWS region from an AWS Lambda Function URL such as:
 * https://xyz123.lambda-url.ap-south-1.on.aws/
 */
export const extractLambdaRegionFromUrl = (rawUrl) => {
  try {
    const { hostname } = new URL(rawUrl);
    const match = hostname.match(/\.lambda-url\.([a-z0-9-]+)\.on\.aws$/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
};

const parseCliArgs = (argv) => {
  const opts = {
    dryRun: false,
    setDefault: false,
    name: null,
    region: null,
    urlEnv: "UPTIME_LAMBDA_URL",
    secretEnv: "UPTIME_LAMBDA_SECRET",
    batchSize: 50,
  };

  for (const arg of argv) {
    if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--set-default") opts.setDefault = true;
    else if (arg.startsWith("--name=")) opts.name = arg.slice("--name=".length).trim();
    else if (arg.startsWith("--region=")) opts.region = arg.slice("--region=".length).trim();
    else if (arg.startsWith("--url-env=")) opts.urlEnv = arg.slice("--url-env=".length).trim();
    else if (arg.startsWith("--secret-env=")) opts.secretEnv = arg.slice("--secret-env=".length).trim();
    else if (arg.startsWith("--batch-size=")) {
      const parsed = Number(arg.slice("--batch-size=".length));
      if (Number.isInteger(parsed) && parsed >= 10 && parsed <= 100) {
        opts.batchSize = parsed;
      }
    }
  }

  return opts;
};

/**
 * Idempotent migration script converting an env-configured Lambda Function URL
 * into a database UptimeRunner record.
 */
export const seedLambdaRunner = async (options = {}) => {
  const urlEnv = options.urlEnv || "UPTIME_LAMBDA_URL";
  const secretEnv = options.secretEnv || "UPTIME_LAMBDA_SECRET";
  const endpointUrl = process.env[urlEnv]?.trim();
  const secretValue = process.env[secretEnv];

  if (!endpointUrl) {
    throw new Error(`Environment variable '${urlEnv}' is not set or empty.`);
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(endpointUrl);
  } catch {
    throw new Error(`Environment variable '${urlEnv}' is not a valid URL.`);
  }

  if (parsedUrl.protocol !== "https:") {
    throw new Error(`Lambda Function URL in '${urlEnv}' must use HTTPS.`);
  }

  if (!secretValue) {
    console.warn(
      `[Seed Lambda Runner] Warning: '${secretEnv}' is currently empty in env. Runner record will reference '${secretEnv}'.`
    );
  }

  const detectedRegion =
    options.region ||
    extractLambdaRegionFromUrl(parsedUrl.href) ||
    process.env.AWS_REGION ||
    "ap-south-1";

  const runnerName = options.name || `AWS Lambda (${detectedRegion})`;
  const batchSize =
    Number.isInteger(options.batchSize) && options.batchSize >= 10 && options.batchSize <= 100
      ? options.batchSize
      : 50;

  const configPayload = {
    url: parsedUrl.href,
    secretEnv,
    region: detectedRegion,
    batchSize,
  };

  if (options.dryRun) {
    console.log("[Seed Lambda Runner] DRY RUN — would upsert runner:", {
      name: runnerName,
      type: "lambda",
      config: configPayload,
      isActive: true,
      setDefault: Boolean(options.setDefault),
    });
    return { dryRun: true, name: runnerName, config: configPayload };
  }

  const existing = await prisma.uptimeRunner.findUnique({
    where: { name: runnerName },
  });

  const runner = await prisma.uptimeRunner.upsert({
    where: { name: runnerName },
    update: {
      type: "lambda",
      isActive: true,
      config: {
        ...(existing?.config && typeof existing.config === "object" ? existing.config : {}),
        ...configPayload,
      },
    },
    create: {
      name: runnerName,
      type: "lambda",
      isActive: true,
      isDefault: false,
      config: configPayload,
    },
  });

  if (options.setDefault) {
    await prisma.$transaction([
      prisma.uptimeRunner.updateMany({
        where: { isDefault: true, id: { not: runner.id } },
        data: { isDefault: false },
      }),
      prisma.uptimeRunner.update({
        where: { id: runner.id },
        data: { isDefault: true, isActive: true },
      }),
    ]);
  }

  console.log("[Seed Lambda Runner] Upserted Lambda runner:", {
    id: runner.id,
    name: runner.name,
    type: runner.type,
    region: detectedRegion,
    secretEnv,
    batchSize,
    isDefault: options.setDefault ? true : runner.isDefault,
  });

  return runner;
};

if (process.argv[1]?.endsWith("seed-lambda-runner.js")) {
  const opts = parseCliArgs(process.argv.slice(2));
  seedLambdaRunner(opts)
    .then(async () => {
      await prisma.$disconnect();
      process.exit(0);
    })
    .catch(async (err) => {
      console.error("[Seed Lambda Runner] Failed:", err.message);
      await prisma.$disconnect().catch(() => {});
      process.exit(1);
    });
}

export default seedLambdaRunner;
