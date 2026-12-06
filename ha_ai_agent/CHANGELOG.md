# Changelog

## 1.1.43

- Add a per-conversation diagnostic ZIP with request-attempt history and redacted context.

## 1.1.42

- Keep Hestia's user-visible replies and progress updates in English.

## 1.1.41

- Add a per-user reasoning-effort control, respecting each model's advertised effort support.

## 1.1.40

- Handle unset BUILD_ARCH/TARGETARCH safely under `set -u` during Docker builds.

## 1.1.39

- Use portable curl retry flags and log the Home Assistant CLI version/architecture during builds.

## 1.1.38

- Pin the Home Assistant CLI release and retry transient asset-download failures during image builds.

## 1.1.37

- Retry wrapped upstream transient provider errors, including HTTP 400 responses reporting HTTP 502.

## 1.1.36

- Retry unusable OpenRouter completions and automatically fall back to another supported model.

## 1.0.0

- Initial standalone release with a custom OpenRouter agent and selectable models.
- Added file inspection, approved file writes and commands, uploads, and Home Assistant configuration checking.