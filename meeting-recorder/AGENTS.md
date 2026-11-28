# GRACE Framework - Project Engineering Protocol

## Keywords
meeting-recorder, windows, wasapi, gigaam, stt, markdown, offline-first, rust, python, tray, portable, openai-compatible

## Annotation
Local-first Windows desktop agent: запись mic + system audio, транскрипция GigaAM на CPU, Markdown-заметки встреч, optional LLM summary через OpenAI-compatible API. Управление: tray, CLI, localhost REST. Portable, один пользователь, UI на русском.

## Execution workflow (atomic steps)

1. Открыть `docs/grace-index.xml` или `docs/development-plan.xml` — найти первый `status="pending"` step (id `P0-001` … `P5-509`).
2. Выполнить только `write-scope` шага; не трогать соседние модули.
3. Прогнать `verify` из шага (зеркало в `docs/verification-plan.xml` → `StepVerification`).
4. Пометить шаг `status="done"` в `development-plan.xml`; при изменении exports — `GraphDelta`.
5. Phase gate: все `required-steps` фазы done → `Gate-Phase-*` в verification-plan.

**Crosswalk:** `docs/grace-index.xml` связывает UC ↔ steps ↔ VF ↔ M-*.

## Core Principles

### 1. Never Write Code Without a Contract
Before generating or editing any module, create or update its file-level MODULE_CONTRACT with PURPOSE, SCOPE, DEPENDS и LINKS.

### 2. Semantic Markup Is Load-Bearing Structure
Markers `START_CLASS_*`, `START_METHOD_*`, `START_BLOCK_*` are navigation anchors.

### 3. Knowledge Graph Is Always Current
`docs/knowledge-graph.xml` — each `M-*` has `implementation-steps` aligned with the plan.

### 4. Verification Is a First-Class Artifact
`docs/verification-plan.xml` — `StepVerification` + `V-M-*` + `VF-*` + `Gate-Phase-0` … `Gate-Phase-5`.

### 5. Top-Down Synthesis
`RequirementsAnalysis -> TechnologyStack -> DevelopmentPlan -> VerificationPlan -> Code + Tests`

### 6. Governed Autonomy
Canonical product spec: `tech_task.md`. Plan version: **1.1.0**, **52 steps**.

## Project-Specific Notes

- **Data directory:** portable `data/`, never in repo `src/`.
- **IPC:** `127.0.0.1:17341` — `docs/openapi-worker.yaml`.
- **Public API:** `127.0.0.1:17340` — `docs/openapi.yaml`.
- **UI:** Russian only.
- **Critical path:** P0-001 → P1-108 → P2-211 → P3-307 → P4-404 → P5-509.
- **Audio migration:** Phase-AM (`docs/audio-capture-migration.xml`) — `portaudio-kit` default; Gate-AM-3.

## File Structure

```text
docs/
  grace-index.xml          # crosswalk UC / steps / modules / VF
  requirements.xml         # v1.1 + AcceptanceMapping + ImplementationSteps per UC
  technology.xml           # v1.1 + ExecutionPhases
  development-plan.xml     # v1.1 + 52 atomic steps
  verification-plan.xml    # v1.1 + StepVerification + Gate-Phase-0..5
  knowledge-graph.xml      # v1.1 + implementation-steps per M-*
  operational-packets.xml
  openapi.yaml
  openapi-worker.yaml
crates/
python-worker/
tests/
tech_task.md
config.yaml.example
```

## Rules for Modifications

1. Read MODULE_CONTRACT before editing.
2. On step complete: update `development-plan.xml` step status.
3. On module/export change: `knowledge-graph.xml` + optional `GraphDelta`.
4. On new branch markers: `verification-plan.xml` `StepVerification` / `V-M-*`.
5. Keep `grace-index.xml` in sync when adding/removing steps.
