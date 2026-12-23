{{- define "manolo.validate" -}}
{{- $root := . -}}
{{- $images := $root.Values.images -}}
{{- if not (kindIs "map" $images) -}}{{ fail "images must be a mapping with gateway and home entries" }}{{- end -}}
{{- range $component := list "gateway" "home" -}}
{{- if not (hasKey $images $component) -}}{{ fail (printf "images.%s is required" $component) }}{{- end -}}
{{- $image := index $images $component -}}
{{- if not (kindIs "map" $image) -}}{{ fail (printf "images.%s must be a mapping" $component) }}{{- end -}}
{{- $repository := $image.repository -}}
{{- if not (kindIs "string" $repository) -}}{{ fail (printf "images.%s.repository is required" $component) }}{{- end -}}
{{- if not (regexMatch "^[^[:space:]@]+$" $repository) -}}{{ fail (printf "images.%s.repository must be a non-empty repository without whitespace or an @ digest" $component) }}{{- end -}}
{{- $digest := $image.digest -}}
{{- if not (kindIs "string" $digest) -}}{{ fail (printf "images.%s.digest is required" $component) }}{{- end -}}
{{- if not (regexMatch "^@?sha256:[0-9a-f]{64}$" $digest) -}}{{ fail (printf "images.%s.digest must be an immutable @sha256:<64 lowercase hex> digest" $component) }}{{- end -}}
{{- $pullPolicy := $image.pullPolicy | default "IfNotPresent" -}}
{{- if not (has $pullPolicy (list "Always" "IfNotPresent" "Never")) -}}{{ fail (printf "images.%s.pullPolicy must be Always, IfNotPresent or Never" $component) }}{{- end -}}
{{- end -}}

{{- $origin := $root.Values.origin -}}
{{- if not (kindIs "string" $origin) -}}{{ fail "origin is required" }}{{- end -}}
{{- if not (regexMatch "^https://[^/?#@[:space:]]+$" $origin) -}}{{ fail "origin must be a bare https origin with no path, query, fragment, credentials or trailing slash" }}{{- end -}}

{{- $gatewaySecret := $root.Values.gatewaySecret -}}
{{- if not (kindIs "string" $gatewaySecret) -}}{{ fail "gatewaySecret is required" }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $gatewaySecret) -}}{{ fail "gatewaySecret must be a Kubernetes Secret name" }}{{- end -}}

{{- $storage := $root.Values.storage -}}
{{- if not (kindIs "map" $storage) -}}{{ fail "storage must be a mapping" }}{{- end -}}
{{- $storageSize := $storage.size | default "10Gi" -}}
{{- if not (kindIs "string" $storageSize) -}}{{ fail "storage.size must be a string quantity" }}{{- end -}}
{{- if not (regexMatch "^[1-9][0-9]*(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$" $storageSize) -}}{{ fail "storage.size must be a positive Kubernetes storage quantity" }}{{- end -}}
{{- $storageClass := $storage.className | default "longhorn" -}}
{{- if not (kindIs "string" $storageClass) -}}{{ fail "storage.className must be a string" }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $storageClass) -}}{{ fail "storage.className must be a StorageClass name" }}{{- end -}}

{{- $updates := $root.Values.updates -}}
{{- if not (kindIs "map" $updates) -}}{{ fail "updates must be a mapping" }}{{- end -}}
{{- $updatesEnabled := $updates.enabled | default false -}}
{{- if not (kindIs "bool" $updatesEnabled) -}}{{ fail "updates.enabled must be a boolean" }}{{- end -}}
{{- $updatesRepository := $updates.repository -}}
{{- if not (kindIs "string" $updatesRepository) -}}{{ fail "updates.repository is required" }}{{- end -}}
{{- if not (regexMatch "^[^[:space:]@]+$" $updatesRepository) -}}{{ fail "updates.repository must be a non-empty repository without whitespace or an @ digest" }}{{- end -}}
{{- $publicKeysSecret := $updates.publicKeysSecret -}}
{{- if not (kindIs "string" $publicKeysSecret) -}}{{ fail "updates.publicKeysSecret is required" }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $publicKeysSecret) -}}{{ fail "updates.publicKeysSecret must be a Kubernetes Secret name" }}{{- end -}}
{{- $registrySecret := $updates.registrySecret -}}
{{- if not (kindIs "string" $registrySecret) -}}{{ fail "updates.registrySecret must be a string (empty for no credentials)" }}{{- end -}}
{{- if ne $registrySecret "" -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $registrySecret) -}}{{ fail "updates.registrySecret must be empty or a Kubernetes Secret name" }}{{- end -}}
{{- end -}}
{{- $interval := $updates.intervalSeconds -}}
{{- if not (or (kindIs "float64" $interval) (kindIs "int64" $interval) (kindIs "int" $interval)) -}}{{ fail "updates.intervalSeconds must be a positive integer number of seconds" }}{{- end -}}
{{- if or (lt (float64 $interval) 30.0) (gt (float64 $interval) 86400.0) (ne (float64 $interval) (float64 (int64 $interval))) -}}{{ fail "updates.intervalSeconds must be an integer from 30 to 86400" }}{{- end -}}

{{- $homes := $root.Values.homes -}}
{{- if not (kindIs "slice" $homes) -}}{{ fail "homes must be a list" }}{{- end -}}
{{- if eq (len $homes) 0 -}}{{ fail "homes is empty: at least one private home is required (fail closed)" }}{{- end -}}
{{- $ids := dict -}}
{{- $secrets := dict -}}
{{- $modelSecrets := dict -}}
{{- range $index, $home := $homes -}}
{{- if not (kindIs "map" $home) -}}{{ fail (printf "homes[%d] must be a mapping" $index) }}{{- end -}}
{{- $id := $home.id -}}
{{- if not (kindIs "string" $id) -}}{{ fail (printf "homes[%d].id is required" $index) }}{{- end -}}
{{- if not (regexMatch "^[a-z]([-a-z0-9]{0,54}[a-z0-9])?$" $id) -}}{{ fail (printf "homes[%d].id must be a Kubernetes DNS label" $index) }}{{- end -}}
{{- if eq $id "gateway" -}}{{ fail "home id 'gateway' is reserved for the gateway" }}{{- end -}}
{{- if hasKey $ids $id -}}{{ fail (printf "duplicate home id %q" $id) }}{{- end -}}
{{- $_ := set $ids $id true -}}
{{- $secret := $home.secret -}}
{{- if not (kindIs "string" $secret) -}}{{ fail (printf "homes[%d].secret is required" $index) }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $secret) -}}{{ fail (printf "homes[%d].secret must be a Kubernetes Secret name" $index) }}{{- end -}}
{{- if eq $secret $gatewaySecret -}}{{ fail (printf "home %q must use a separate Secret from the gateway" $id) }}{{- end -}}
{{- if hasKey $modelSecrets $secret -}}{{ fail (printf "home %q must use a separate Secret from every modelProxy Secret" $id) }}{{- end -}}
{{- if hasKey $secrets $secret -}}{{ fail (printf "home %q must use an independent Secret; duplicate secret %q" $id $secret) }}{{- end -}}
{{- $_ := set $secrets $secret true -}}
{{- if hasKey $home "gitIdentity" -}}
{{- $git := $home.gitIdentity -}}
{{- if not (kindIs "map" $git) -}}{{ fail (printf "homes[%d].gitIdentity must be a mapping" $index) }}{{- end -}}
{{- range $field := list "name" "email" -}}
{{- $value := index $git $field -}}
{{- if or (not (kindIs "string" $value)) (eq (trim $value) "") (regexMatch "[[:cntrl:]<>]" $value) (contains "$" $value) -}}
{{- fail (printf "homes[%d].gitIdentity.%s must be non-empty literal Git identity text" $index $field) -}}
{{- end -}}
{{- end -}}
{{- if not (regexMatch "^[^@[:space:]]+@[^@[:space:]]+$" $git.email) -}}{{ fail (printf "homes[%d].gitIdentity.email must be an email address" $index) }}{{- end -}}
{{- end -}}
{{- if hasKey $home "ownerName" -}}
{{- $ownerName := $home.ownerName -}}
{{- if or (not (kindIs "string" $ownerName)) (ne (trim $ownerName) $ownerName) (eq (trim $ownerName) "") (not (regexMatch "^[^[:cntrl:]]{1,200}$" $ownerName)) -}}
{{- fail (printf "homes[%d].ownerName must be 1 to 200 trimmed literal characters without control characters" $index) -}}
{{- end -}}
{{- end -}}
{{- if hasKey $home "storage" -}}
{{- $homeStorage := $home.storage -}}
{{- if not (kindIs "string" $homeStorage) -}}{{ fail (printf "homes[%d].storage must be a string quantity" $index) }}{{- end -}}
{{- if not (regexMatch "^[1-9][0-9]*(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$" $homeStorage) -}}{{ fail (printf "homes[%d].storage must be a positive Kubernetes storage quantity" $index) }}{{- end -}}
{{- end -}}
{{- if hasKey $home "storageClassName" -}}
{{- $homeClass := $home.storageClassName -}}
{{- if not (kindIs "string" $homeClass) -}}{{ fail (printf "homes[%d].storageClassName must be a string" $index) }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $homeClass) -}}{{ fail (printf "homes[%d].storageClassName must be a StorageClass name" $index) }}{{- end -}}
{{- end -}}
{{- if hasKey $home "modelProxy" -}}
{{- $modelProxy := $home.modelProxy -}}
{{- if not (kindIs "map" $modelProxy) -}}{{ fail (printf "homes[%d].modelProxy must be a mapping" $index) }}{{- end -}}
{{- $modelSecret := $modelProxy.secret -}}
{{- if not (kindIs "string" $modelSecret) -}}{{ fail (printf "homes[%d].modelProxy.secret is required" $index) }}{{- end -}}
{{- if not (regexMatch "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" $modelSecret) -}}{{ fail (printf "homes[%d].modelProxy.secret must be a Kubernetes Secret name" $index) }}{{- end -}}
{{- if eq $modelSecret $gatewaySecret -}}{{ fail (printf "home %q modelProxy must use a separate Secret from the gateway" $id) }}{{- end -}}
{{- if eq $modelSecret $secret -}}{{ fail (printf "home %q modelProxy must use a separate Secret from its home Secret" $id) }}{{- end -}}
{{- if hasKey $secrets $modelSecret -}}{{ fail (printf "home %q modelProxy must use a separate Secret from every home Secret" $id) }}{{- end -}}
{{- if hasKey $modelSecrets $modelSecret -}}{{ fail (printf "home %q modelProxy must use an independent Secret; duplicate secret %q" $id $modelSecret) }}{{- end -}}
{{- $_ := set $modelSecrets $modelSecret true -}}
{{- $models := $modelProxy.models -}}
{{- if not (kindIs "slice" $models) -}}{{ fail (printf "homes[%d].modelProxy.models must be a non-empty list of model IDs" $index) }}{{- end -}}
{{- if eq (len $models) 0 -}}{{ fail (printf "homes[%d].modelProxy.models must be a non-empty list of model IDs" $index) }}{{- end -}}
{{- $seenModels := dict -}}
{{- range $modelIndex, $modelId := $models -}}
{{- if not (kindIs "string" $modelId) -}}{{ fail (printf "homes[%d].modelProxy.models[%d] must be a model ID string" $index $modelIndex) }}{{- end -}}
{{- if not (regexMatch "^[^[:space:][:cntrl:]]{1,200}$" $modelId) -}}{{ fail (printf "homes[%d].modelProxy.models[%d] must be a non-empty model ID without whitespace or control characters" $index $modelIndex) }}{{- end -}}
{{- if hasKey $seenModels $modelId -}}{{ fail (printf "homes[%d].modelProxy.models has duplicate model %q" $index $modelId) }}{{- end -}}
{{- $_ := set $seenModels $modelId true -}}
{{- end -}}
{{- end -}}
{{- $homeUpdates := dict -}}
{{- if hasKey $home "updates" -}}
{{- if not (kindIs "map" $home.updates) -}}{{ fail (printf "homes[%d].updates must be a mapping" $index) }}{{- end -}}
{{- $homeUpdates = $home.updates -}}
{{- end -}}
{{- $channel := "stable" -}}
{{- if hasKey $homeUpdates "channel" -}}
{{- $channel = $homeUpdates.channel -}}
{{- if not (kindIs "string" $channel) -}}{{ fail (printf "homes[%d].updates.channel must be stable, canary or pinned" $index) }}{{- end -}}
{{- if not (has $channel (list "stable" "canary" "pinned")) -}}{{ fail (printf "homes[%d].updates.channel must be stable, canary or pinned" $index) }}{{- end -}}
{{- end -}}
{{- $digest := $homeUpdates.digest -}}
{{- if eq $channel "pinned" -}}
{{- if not (kindIs "string" $digest) -}}{{ fail (printf "homes[%d].updates.digest is required when channel is pinned" $index) }}{{- end -}}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" $digest) -}}{{ fail (printf "homes[%d].updates.digest must be sha256:<64 lowercase hex> when channel is pinned" $index) }}{{- end -}}
{{- else -}}
{{- if hasKey $homeUpdates "digest" -}}
{{- if not (kindIs "string" $digest) -}}{{ fail (printf "homes[%d].updates.digest must be a string" $index) }}{{- end -}}
{{- if ne $digest "" -}}{{ fail (printf "homes[%d].updates.digest is only allowed when channel is pinned" $index) }}{{- end -}}
{{- end -}}
{{- end -}}
{{- if hasKey $homeUpdates "grants" -}}
{{- $grants := $homeUpdates.grants -}}
{{- if not (kindIs "map" $grants) -}}{{ fail (printf "homes[%d].updates.grants must be a mapping" $index) }}{{- end -}}
{{- range $target, $actions := $grants -}}
{{- if not (kindIs "string" $target) -}}{{ fail (printf "homes[%d].updates.grants keys must be strings" $index) }}{{- end -}}
{{- if not (regexMatch "^manolo[.-][a-z][a-z0-9-]{0,62}$" $target) -}}{{ fail (printf "homes[%d].updates.grants keys must name Manolo components" $index) }}{{- end -}}
{{- if or (not (kindIs "slice" $actions)) (empty $actions) -}}{{ fail (printf "homes[%d].updates.grants.%s must be a non-empty list of capability strings" $index $target) }}{{- end -}}
{{- range $action := $actions -}}
{{- if not (kindIs "string" $action) -}}{{ fail (printf "homes[%d].updates.grants.%s entries must be strings" $index $target) }}{{- end -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,62}$" $action) -}}{{ fail (printf "homes[%d].updates.grants.%s entries must name capabilities" $index $target) }}{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- $pullSecrets := $root.Values.imagePullSecrets -}}
{{- if not (kindIs "slice" $pullSecrets) -}}{{ fail "imagePullSecrets must be a list" }}{{- end -}}
{{- end -}}

{{- define "manolo.image" -}}
{{- $raw := .digest -}}
{{- if hasPrefix "@" $raw -}}
{{- printf "%s%s" .repository $raw -}}
{{- else -}}
{{- printf "%s@%s" .repository $raw -}}
{{- end -}}
{{- end -}}

{{- define "manolo.updatePolicy" -}}
{{- $home := . -}}
{{- $updates := dict -}}
{{- if hasKey $home "updates" -}}
{{- $updates = $home.updates -}}
{{- end -}}
{{- $channel := "stable" -}}
{{- if hasKey $updates "channel" -}}
{{- $channel = $updates.channel -}}
{{- end -}}
{{- $grants := dict "manolo.home" (list "checkpoints") "manolo-updates" (list "update-request") -}}
{{- if hasKey $updates "grants" -}}
{{- $grants = $updates.grants -}}
{{- end -}}
{{- $policy := dict "channel" $channel -}}
{{- if eq $channel "pinned" -}}
{{- $_ := set $policy "digest" $updates.digest -}}
{{- end -}}
{{- $_ := set $policy "grants" $grants -}}
{{- toJson $policy -}}
{{- end -}}

{{- define "manolo.modelsJson" -}}
{{- $proxy := .modelProxy -}}
{{- $catalog := include "manolo.modelCatalog" . | fromYaml -}}
{{- $models := list -}}
{{- range $id := $proxy.models -}}
{{- $models = append $models (merge (dict "id" $id) (get $catalog $id | default dict)) -}}
{{- end -}}
{{- $provider := dict
  "baseUrl" "http://model-proxy.ai.svc.cluster.local:8317/v1"
  "api" "openai-completions"
  "apiKey" "!cat /etc/manolo-model/api-key"
  "models" $models -}}
{{- toJson (dict "providers" (dict "manolo-model-proxy" $provider)) -}}
{{- end -}}

{{- define "manolo.piJson" -}}
{{- $first := index .modelProxy.models 0 -}}
{{- $catalog := include "manolo.modelCatalog" . | fromYaml -}}
{{- $model := get $catalog $first | default dict -}}
{{- $thinking := dig "thinkingLevelMap" "medium" "medium" $model | default "high" -}}
{{- $choice := dict
  "provider" (dict "thing" "pi.providers.compatible:manolo-model-proxy")
  "model" $first
  "thinking" $thinking -}}
{{- toJson (dict "kinds" (dict "pi.sessions.defaults" (dict "value" (dict "model" $choice)))) -}}
{{- end -}}

{{- define "manolo.podLabels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/part-of: manolo
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
{{- end -}}

{{- define "manolo.labels" -}}
{{ include "manolo.podLabels" . }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" }}
{{- end -}}
