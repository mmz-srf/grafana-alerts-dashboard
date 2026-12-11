# Grafana Alerts Dashboard Helm Chart

This Helm chart deploys the Grafana Alerts Dashboard application to Kubernetes.

## Prerequisites

- Kubernetes 1.19+
- Helm 3.0+
- Docker image built and pushed to a registry

## Installation

### Quick Start

```bash
# Add your custom values
helm install grafana-alerts-dashboard ./helm/grafana-alerts-dashboard \
  --set image.repository=your-registry/grafana-alerts-dashboard \
  --set image.tag=latest
```

### Using a values file

```bash
helm install grafana-alerts-dashboard ./helm/grafana-alerts-dashboard \
  -f custom-values.yaml
```

## Configuration

### Basic Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `replicaCount` | Number of replicas | `1` |
| `image.repository` | Image repository | `grafana-alerts-dashboard` |
| `image.tag` | Image tag | `latest` |
| `image.pullPolicy` | Image pull policy | `IfNotPresent` |

### Service Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `service.type` | Service type | `ClusterIP` |
| `service.port` | Service port | `3001` |
| `service.targetPort` | Container port | `3001` |

### Ingress Configuration

| Parameter | Description | Default |
|-----------|-------------|---------|
| `ingress.enabled` | Enable ingress | `false` |
| `ingress.className` | Ingress class name | `nginx` |
| `ingress.hosts[0].host` | Hostname | `grafana-alerts.example.com` |
| `ingress.tls` | TLS configuration | `[]` |

### Application Environment Variables

| Parameter | Description | Default |
|-----------|-------------|---------|
| `env.NODE_ENV` | Node environment | `production` |
| `env.PORT` | Application port | `3001` |
| `env.CORS_ORIGIN` | CORS origin | `*` |

### Login (optional)

Full documentation: [docs/AUTHENTICATION.md](../../docs/AUTHENTICATION.md).
`AUTH_SESSION_SECRET` and `AUTH_USERS` go into the secret (`secrets.*`), the
rest are plain `env.*` values.

| Parameter | Description | Default |
|-----------|-------------|---------|
| `env.AUTH_ENABLED` | Turns login on | `"false"` |
| `secrets.AUTH_SESSION_SECRET` | HMAC key for session tokens, >= 32 chars, keep stable | – |
| `secrets.AUTH_USERS` | JSON array of `{username, passwordHash, name?}` | – |
| `env.AUTH_SESSION_TTL_DAYS` | Session lifetime in days. Sliding, no absolute maximum while a client keeps refreshing; rotate the secret to end all sessions | `7` |
| `env.AUTH_TRUST_PROXY` | Number of reverse proxies in front (Express `trust proxy`). **Global**: also changes `req.ip`, `req.protocol`/`secure` and `req.hostname`. `"true"` trusts a client-supplied (spoofable) `X-Forwarded-For` and defeats the login rate limit. Set to `""` to leave it unset | `"1"` when `ingress.enabled`, otherwise unset |
| `env.AUTH_REVOCATION_FILE` | File that keeps logged-out sessions across restarts. Single instance only. Set automatically by `persistence.enabled` | unset |
| `env.AUTH_WS_ORIGIN_CHECK` | `"false"` disables the websocket `Origin` check | `"true"` |
| `env.AUTH_COOKIE_SECURE` | `auto`, `true` or `false` | `auto` |
| `persistence.enabled` | Mount a volume and set `AUTH_REVOCATION_FILE` to a file in it | `false` |
| `persistence.existingClaim` | Existing PVC to use; empty = `emptyDir` (survives container restarts, not pod re-creation) | `""` |
| `persistence.mountPath` / `persistence.fileName` | Where the file lives | `/data` / `revoked-sessions.json` |
| `extraVolumes` / `extraVolumeMounts` | Additional volumes, added as-is | `[]` |

The volume is writable for the container user (uid 1000) through
`podSecurityContext.fsGroup: 1000`. The chart deploys a single pod; don't mount
the same volume into several instances, they would overwrite each other's file.

### Resource Limits

| Parameter | Description | Default |
|-----------|-------------|---------|
| `resources.limits.cpu` | CPU limit | `500m` |
| `resources.limits.memory` | Memory limit | `512Mi` |
| `resources.requests.cpu` | CPU request | `250m` |
| `resources.requests.memory` | Memory request | `256Mi` |

## Examples

### Enable Ingress with TLS

```yaml
ingress:
  enabled: true
  className: nginx
  annotations:
    cert-manager.io/cluster-issuer: letsencrypt-prod
  hosts:
    - host: grafana-alerts.yourdomain.com
      paths:
        - path: /
          pathType: Prefix
  tls:
    - secretName: grafana-alerts-tls
      hosts:
        - grafana-alerts.yourdomain.com
```

### Configure Grafana Connection

```yaml
env:
  NODE_ENV: production
  PORT: "3001"
  GRAFANA_URL: "https://grafana.yourdomain.com"
  GRAFANA_API_KEY: "your-api-key"
```

### Use Secrets for Sensitive Data

```yaml
envFrom:
  - secretRef:
      name: grafana-alerts-secrets
```

Then create the secret:

```bash
kubectl create secret generic grafana-alerts-secrets \
  --from-literal=GRAFANA_API_KEY=your-api-key
```

### Enable Autoscaling

```yaml
autoscaling:
  enabled: true
  minReplicas: 2
  maxReplicas: 5
  targetCPUUtilizationPercentage: 80
```

## Upgrading

```bash
helm upgrade grafana-alerts-dashboard ./helm/grafana-alerts-dashboard \
  -f custom-values.yaml
```

## Uninstalling

```bash
helm uninstall grafana-alerts-dashboard
```

## Building and Pushing Docker Image

Before deploying, build and push your Docker image:

```bash
# Build the image
docker build -t your-registry/grafana-alerts-dashboard:latest .

# Push to registry
docker push your-registry/grafana-alerts-dashboard:latest
```

## Troubleshooting

### Check pod status
```bash
kubectl get pods -l app.kubernetes.io/name=grafana-alerts-dashboard
```

### View logs
```bash
kubectl logs -l app.kubernetes.io/name=grafana-alerts-dashboard
```

### Check service
```bash
kubectl get svc grafana-alerts-dashboard
```

### Port-forward for local testing
```bash
kubectl port-forward svc/grafana-alerts-dashboard 8080:3001
```
