<div align="center">
  <img src="../assets/icon.png" alt="ReviewDock" width="88" height="88" />
  <h1>ReviewDock</h1>
  <p><strong>Orca용 멀티 에이전트 코드 리뷰 워크벤치</strong></p>
  <p>
    <a href="../README.md">English</a> ·
    <a href="README.zh-CN.md">简体中文</a> ·
    <a href="README.zh-TW.md">繁體中文</a> ·
    <a href="README.ja.md">日本語</a> ·
    <strong>한국어</strong> ·
    <a href="README.es.md">Español</a> ·
    <a href="README.fr.md">Français</a> ·
    <a href="README.pt.md">Português</a> ·
    <a href="README.ru.md">Русский</a> ·
    <a href="README.tr.md">Türkçe</a> ·
    <a href="README.de.md">Deutsch</a>
  </p>
  <p>
    <a href="../CHANGELOG.md">변경 이력</a> ·
    <a href="../LICENSE">MIT 라이선스</a>
  </p>
  <img src="../assets/cover.png" alt="ReviewDock 커버" width="100%" />
</div>

---

**ReviewDock**은 [Orca](https://orca.dev)를 위한 로컬 우선 사이드바·상태 표시줄 코드 리뷰 워크벤치입니다. 8개 AI 에이전트 중 1~N명의 리뷰어를 선택해 모델, 추론 강도, 최대 라운드 품질 게이트를 한곳에서 관리하고, 현재 포커스된 워크스페이스에 병렬 읽기 전용 리뷰를 바로 실행할 수 있습니다. 외부 네트워크 호출·프록시·텔레메트리가 전혀 없으며 Orca의 기본 UI 언어 및 테마와 완벽하게 연동됩니다.

## 빠른 시작

1. **ReviewDock 설치**:
   ```bash
   orca plugin install etheranl/reviewdock
   ```
   *(코드 실행 권한이 있는 플러그인을 처음 활성화할 때 Orca는 요청 권한 목록과 확인용 `--approve <fingerprint>` 명령을 표시합니다.)*
2. **패널 열기**: Orca 하단 상태 표시줄의 `ReviewDock`을 클릭하거나 명령 팔레트에서 `ReviewDock: Toggle Panel`을 실행합니다.
3. **리뷰 라인업 구성**: 프리셋(`빠름` / `균형` / `정밀`)을 선택하거나 에이전트별 모델, 추론 강도, 참여 리뷰어를 직접 조정합니다.
4. **리뷰 실행**:
   - **리뷰 시작**: 현재 포커스된 워크스페이스에 대해 단일 라운드 읽기 전용 리뷰를 즉시 시작합니다.
   - **/cr 복사**: 프로젝트 채팅창에 붙여넣어(내장 [`skills/cr/SKILL.md`](../skills/cr/SKILL.md) 설치 시) Codex 코디네이터 세션을 포함한 다중 라운드 **리뷰 → 수정 → 재검증** 루프를 실행합니다.

## 주요 기능

- **다중 선택 합동 리뷰**: 단일 주력 에이전트 또는 2~3개 이상의 에이전트(예: `Codex + Antigravity + Devin`)를 동시에 병렬 실행하고, 각 리포트를 `~/.orca/cr-reports/`에 독립적으로 영구 저장합니다.
- **8개 AI 에이전트 및 로컬 카탈로그 자동 탐색**:
  - **Codex**, **Devin**(공급업체 → 모델 제품군 → 추론 강도 3단계 선택, Fusion 미사용 단일 모델, 새 터미널용 **새 터미널에 자동 적용** `DEVIN_MODEL` 훅 지원), **Antigravity**, **Cursor**, **Claude**, **Pi**, **MiMo Code**, **OpenCode** 지원.
  - macOS / Linux / Windows에서 로컬 Orca(`agent-model-catalog.db`) 및 Devin Desktop 캐시를 자동 탐색하며, 캐시가 없을 때 내장 목록으로 안전하게 대체됩니다.
- **Orca 기본 언어 자동 추종 (11개 언어 지원)**:
  - Orca의 `profile-state.db`에서 `uiLanguage`(`en`, `zh`, `zh-Hant`, `ko`, `ja`, `es`, `fr`, `pt`, `ru`, `tr`, `de`)를 자동 감지하여 사이드바 패널과 상태 표시줄 툴팁을 언어 혼재 없이 현지화합니다.
  - Orca가 `system`으로 설정된 경우 시스템 로캘을 따르며, `REVIEWDOCK_UI_LOCALE=<locale>` 환경 변수로 수동 지정도 가능합니다.
- **프리셋 및 네이티브 품질 UI**:
  - 원클릭 **빠름 / 균형 / 정밀** 프리셋으로 8개 에이전트를 한 번에 동기화하면서 `~/.orca/cr-models.json`에 저장한 사용자 지정 프리셋도 보존합니다.
  - 카드 헤더 드래그 앤 드롭(또는 드래그 그립에서 `↑` / `↓` / `←` / `→` 키)으로 에이전트 순서를 바꾸고 **주요 에이전트**와 **기타 에이전트** 사이를 이동할 수 있습니다.
  - Orca 다크/라이트 `--orca-*` 토큰, `prefers-reduced-motion`, `prefers-reduced-transparency`에 네이티브 대응합니다.
- **최대 라운드 품질 게이트**:
  - `maxRounds`(`1–20`회)와 **상한 도달 시 자동 통과**를 독립적으로 설정할 수 있습니다.
  - 미해결 **Medium / High** 이슈는 라운드 수와 무관하게 항상 차단됩니다. 상한 도달 시 중/고위험 이슈가 없으면 자동 통과 활성화 시 저위험 항목만 안내하고 통과하며, 비활성화 시 저위험 항목도 해결 또는 승인이 필요합니다.
- **로컬 우선 보안 및 안정성**:
  - **엄격한 워크스페이스 격리**: 포커스된 로컬 워크스페이스 ID와 realpath/심볼릭 링크 경계를 검증하여 `/`, `$HOME`, `/tmp`, `/var/folders`, Bot Home을 차단하며 Git worktree와 비-Git 폴더 모두 지원합니다.
  - **멱등 실행 레지스트리 및 충돌 방지 리포트**: 에이전트별 실행 상태를 영구 기록해 재시도 시 중복 실행을 방지하고, 각 실행을 독립 디렉터리에 저장합니다.
  - **Fail-closed 설정 저장**: `~/.orca/cr-models.json`은 배타적 `.lock` 파일 + SHA-256 비교-교환 + 원자적 교체를 사용하며 손상된 설정을 임의로 덮어쓰지 않습니다.
  - **100% 오프라인 & 무프록시**: 외부 CDN, 텔레메트리, `*_BASE_URL` 또는 OAuth 릴레이 주입이 전혀 없습니다.

## 지원 에이전트 및 실행 기능

| 에이전트 | 직접 실행 채널 | 모델 | 추론 강도 | 속도 옵션 | 비고 |
| --- | --- | :---: | :---: | :---: | --- |
| **Codex** | 채팅 `/cr` 세션 | ✅ | ✅ | — | 프로젝트 채팅 코디네이터 세션으로 실행; 패널에서 `/cr 복사` 제공 |
| **Devin** | 제어된 `devin -p` CLI | ✅ | 모델 ID 기반 | ✅ | 워크스페이스 신뢰 유지; 새 터미널용 `DEVIN_MODEL` 훅 선택 지원 |
| **Antigravity** | `orca agent launch` | ✅ | ✅ | ✅ | 로컬 Orca 카탈로그에서 자동 탐색 |
| **Claude** | `orca agent launch` | ✅ | ✅ | 변형 ID 기반 | 단독 Fast 모드는 Claude 클라이언트 설정을 따름 |
| **Cursor** | `orca agent launch` | ✅ | — | ✅ | `auto` 및 명시적 모델 ID 지원 |
| **Pi** | `orca agent launch` | ✅ | ✅ | ✅ | 추론 강도를 Pi `--thinking`으로 자동 매핑 |
| **OpenCode** | `orca agent launch` | ✅ | — | ✅ | `default` 또는 명시적 모델 ID 사용 |
| **MiMo Code** | `orca agent launch` | — | — | — | 모델과 속도는 MiMo Code 클라이언트 설정을 따름 |

## 명령어 및 선택적 `/cr` 다중 라운드 스킬

Orca 명령 팔레트에서 `ReviewDock`을 검색하세요:
- `ReviewDock: Toggle Panel` — 사이드바 패널 열기/닫기(상태 표시줄 클릭과 동일)
- `ReviewDock: Start Workspace Review` — 포커스된 워크스페이스에 읽기 전용 리뷰 실행
- `ReviewDock: Cycle Review Preset` — 프리셋 순환 전환(빠름 / 균형 / 정밀)
- `ReviewDock: Refresh Model Catalog` — 로컬 Orca/Devin 모델 캐시 및 UI 언어 새로고침

다중 라운드 `/cr` 채팅 오케스트레이션(Codex 실행 및 `--panel-run` 이어서 실행 포함) 활성화:
```bash
mkdir -p ~/.agents/skills/cr
cp skills/cr/SKILL.md ~/.agents/skills/cr/SKILL.md
```

## 설정 파일 및 환경 변수

| 경로 / 변수 | 설명 |
| --- | --- |
| `~/.orca/cr-models.json` | ReviewDock 영구 설정(리뷰어 목록, 에이전트별 모델/추론/속도, 프리셋, 배치 순서, 라운드 게이트 정책). 구버전 현지화 공급업체 이름도 자동 정규화됩니다. |
| `~/.orca/cr-reports/<project>/<runId>/` | 실행별 독립 디렉터리(`run-meta.json`, 리뷰 명세 `spec-<agent>.md`, 마크다운 리포트 `<agent>-review.md`). |
| `REVIEWDOCK_UI_LOCALE` | Orca UI 언어 대신 고정 언어를 사용하고 싶을 때 지정하는 선택적 환경 변수(예: `ko`, `en`, `zh`, `ja`, `de`). |

## 권한 및 개인정보 보호

ReviewDock은 Orca `trusted-worker` 플러그인으로서 최소한의 권한 2가지만 요청합니다:
- `workspace:read` — 포커스된 워크스페이스 식별자와 로컬 목록을 읽어 정확히 선택한 프로젝트에서 리뷰를 실행합니다.
- `workspace:write` — 상태 표시줄 항목 클릭 시 Orca 오른쪽 사이드바를 토글합니다.

Devin 카드의 **새 터미널에 자동 적용**을 켜더라도 공식 `devin` 실행 시 `DEVIN_MODEL` 환경 변수만 전달하며, 전역 에이전트 설정 변경이나 프록시 주입은 하지 않습니다.

## 자주 묻는 질문 (FAQ)

- **왜 Codex는 프로젝트 채팅에 `/cr`를 붙여넣으라고 안내하나요?**  
  Codex 리뷰는 수정·재검토·세션 이력을 워크스페이스에 유지하기 위해 코디네이터 채팅 세션에서 실행됩니다. ReviewDock이 실행 디렉터리를 준비하고 원클릭으로 정확한 `/cr` 명령을 클립보드에 복사해 줍니다.
- **패널 언어는 어떻게 변경하나요?**  
  **Orca 설정 → 언어**의 11개 기본 언어를 자동으로 따릅니다. 언어 변경 후 패널 오른쪽 상단의 새로고침 아이콘을 누르거나 패널을 다시 열면 즉시 동기화됩니다.
- **Orca나 Devin에 새 모델을 추가했는데 목록에 보이지 않습니다.**  
  패널 오른쪽 상단의 새로고침 아이콘(또는 `ReviewDock: Refresh Model Catalog`)을 눌러 로컬 캐시를 다시 스캔하세요.

## 스크린샷

<p align="center">
  <img src="../assets/screenshot-dark.png" alt="ReviewDock 다크 테마" width="49%" />
  <img src="../assets/screenshot-light.png" alt="ReviewDock 라이트 테마" width="49%" />
</p>

## 개발 및 테스트

```bash
# 매니페스트, 권한, 아이콘, 커버, 스크린샷 검증
orca plugin validate .

# 전체 격리 테스트 스위트 실행(Worker, 카탈로그, i18n, Runner, 실제 Chromium CSP DOM 테스트)
orca plugin test .

# 개발 중 실시간 리로드
orca plugin dev watch .

# 커밋된 HEAD에서 카탈로그 릴리스 항목 생성
orca plugin release-entry . --json
```

## 라이선스

[MIT](../LICENSE) © [etheranl](https://github.com/etheranl)
