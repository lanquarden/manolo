{{- define "manolo.validate" -}}
{{- $root := . -}}
{{- $image := $root.Values.image -}}
{{- if not (kindIs "map" $image) -}}{{ fail "image must be a mapping" }}{{- end -}}
{{- $repository := $image.repository -}}
{{- if not (kindIs "string" $repository) -}}{{ fail "image.repository is required" }}{{- end -}}
{{- if not (regexMatch "^[^[:space:]@]+$" $repository) -}}{{ fail "image.repository must be a non-empty repository without whitespace or an @ digest" }}{{- end -}}
{{- $digest := $image.digest -}}
{{- if not (kindIs "string" $digest) -}}{{ fail "image.digest is required" }}{{- end -}}
{{- if not (regexMatch "^@?sha256:[0-9a-f]{64}$" $digest) -}}{{ fail "image.digest must be an immutable @sha256:<64 lowercase hex> digest" }}{{- end -}}
{{- $pullPolicy := $image.pullPolicy | default "IfNotPresent" -}}
{{- if not (has $pullPolicy (list "Always" "IfNotPresent" "Never")) -}}{{ fail "image.pullPolicy must be Always, IfNotPresent or Never" }}{{- end -}}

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

{{- $homes := $root.Values.homes -}}
{{- if not (kindIs "slice" $homes) -}}{{ fail "homes must be a list" }}{{- end -}}
{{- if eq (len $homes) 0 -}}{{ fail "homes is empty: at least one private home is required (fail closed)" }}{{- end -}}
{{- $ids := dict -}}
{{- $secrets := dict -}}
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
{{- if hasKey $secrets $secret -}}{{ fail (printf "home %q must use an independent Secret; duplicate secret %q" $id $secret) }}{{- end -}}
{{- $_ := set $secrets $secret true -}}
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
{{- end -}}

{{- $pullSecrets := $root.Values.imagePullSecrets -}}
{{- if not (kindIs "slice" $pullSecrets) -}}{{ fail "imagePullSecrets must be a list" }}{{- end -}}
{{- end -}}

{{- define "manolo.image" -}}
{{- $raw := .Values.image.digest -}}
{{- if hasPrefix "@" $raw -}}
{{- printf "%s%s" .Values.image.repository $raw -}}
{{- else -}}
{{- printf "%s@%s" .Values.image.repository $raw -}}
{{- end -}}
{{- end -}}

{{- define "manolo.labels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/part-of: manolo
app.kubernetes.io/component: {{ .component }}
app.kubernetes.io/managed-by: {{ .root.Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .root.Chart.Name .root.Chart.Version | replace "+" "_" }}
{{- end -}}
