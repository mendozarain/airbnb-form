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
API_DIGEST="$(gcloud artifacts docker images describe "$REGION-docker.pkg.dev/$PROJECT/cozy/api:latest" --project="$PROJECT" --format='value(image_summary.digest)')"
WORKER_DIGEST="$(gcloud artifacts docker images describe "$REGION-docker.pkg.dev/$PROJECT/cozy/worker:latest" --project="$PROJECT" --format='value(image_summary.digest)')"
perl -i -pe "s#cozy/api(:latest|\@sha256:[a-f0-9]+)#cozy/api\@${API_DIGEST}#g" gcp/cozy-api.yaml
perl -i -pe "s#cozy/worker(:latest|\@sha256:[a-f0-9]+)#cozy/worker\@${WORKER_DIGEST}#g" gcp/cozy-browser-worker.yaml
gcloud run services replace gcp/cozy-api.yaml --project="$PROJECT" --region="$REGION" --quiet
gcloud run services replace gcp/cozy-browser-worker.yaml --project="$PROJECT" --region="$REGION" --quiet

echo "3/4 Building frontend..."
npm run build --workspace shared
npm run build --workspace frontend

echo "4/4 Deploying Firebase Hosting + Firestore rules & indexes..."
npx -y firebase-tools@latest deploy --only hosting,firestore --project="$PROJECT" --non-interactive
echo "Live at https://${PROJECT}.web.app"
