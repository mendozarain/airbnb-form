#!/usr/bin/env bash
set -euo pipefail

PROJECT="${GCP_PROJECT:-cozy-d714}"
REGION="${GCP_REGION:-asia-southeast1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

echo "1/4 Building container images on Cloud Build..."
gcloud builds submit --project="$PROJECT" --region="$REGION" --config=gcp/cloudbuild-api.yaml . &
PID_API=$!
gcloud builds submit --project="$PROJECT" --region="$REGION" --config=gcp/cloudbuild-worker.yaml . &
PID_WORKER=$!
wait "$PID_API" "$PID_WORKER"

echo "2/4 Deploying Cloud Run services (cozy-api + cozy-browser-worker)..."
gcloud run services replace gcp/cozy-api.yaml --project="$PROJECT" --region="$REGION" --quiet
gcloud run services replace gcp/cozy-browser-worker.yaml --project="$PROJECT" --region="$REGION" --quiet

echo "3/4 Building frontend..."
npm run build --workspace shared
npm run build --workspace frontend

echo "4/4 Deploying Firebase Hosting..."
npx -y firebase-tools@latest deploy --only hosting --project="$PROJECT" --non-interactive
echo "Live at https://${PROJECT}.web.app"
