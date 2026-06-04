# Skill: ios-conventions

Conventions for our iOS app (Swift, SwiftUI). Apply to any change in the iOS
target. Following these is how your change matches the existing codebase and
passes review.

## Architecture: MVVM + Coordinator

```
View (SwiftUI)        →  declarative UI only; no networking, no business logic
ViewModel             →  @MainActor ObservableObject; owns view state + intent handling
Coordinator           →  owns navigation; decides which screen comes next
Service / Repository  →  networking + persistence; injected into ViewModels
```

- A **View never** calls the network or a service directly. It reads `@Published`
  state from its `ViewModel` and sends user intents back as methods.
- A **ViewModel** is `@MainActor final class FooViewModel: ObservableObject`,
  exposes `@Published private(set)` state, and receives dependencies via its
  initializer (constructor injection — no singletons reached for inside).
- **Navigation lives in Coordinators**, not in Views. A View asks its
  ViewModel/Coordinator to navigate; it does not construct the next screen's
  dependencies itself.

## Where things live

```
App/
├── Features/
│   └── <FeatureName>/
│       ├── <FeatureName>View.swift
│       ├── <FeatureName>ViewModel.swift
│       └── <FeatureName>Coordinator.swift
├── Services/                       # networking, persistence, shared clients
├── Models/                         # Codable domain models
└── DesignSystem/                   # shared components, colors, typography
AppTests/
└── Features/<FeatureName>/<FeatureName>ViewModelTests.swift
AppUITests/
└── <FeatureName>UITests.swift
```

- **Unit tests** go in `AppTests/`, mirroring the `Features/` tree. ViewModels
  are the primary unit-test target (Views are not unit-tested).
- **UI tests** go in `AppUITests/`.

## How to add a screen

1. Create `App/Features/<Name>/` with the three files:
   `<Name>View.swift`, `<Name>ViewModel.swift`, and either reuse the feature's
   existing `Coordinator` or add `<Name>Coordinator.swift`.
2. **ViewModel first.** Define `@Published private(set)` state and intent
   methods. Inject services through `init`. Keep it `@MainActor`.
3. **View** binds to the ViewModel via `@StateObject` (owner) or
   `@ObservedObject` (passed in). No logic in the view body beyond layout +
   sending intents.
4. **Wire navigation** through the Coordinator — register the route and the
   push/present transition there, not in the View.
5. Use **DesignSystem** components and tokens (colors, spacing, typography).
   Do not hardcode hex colors or magic spacing numbers.
6. Add `AppTests/Features/<Name>/<Name>ViewModelTests.swift` covering the
   ViewModel's state transitions (loading → loaded → error at minimum).

## Conventions

- **Naming:** types `PascalCase`, properties/functions `camelCase`. Suffix by
  role: `*View`, `*ViewModel`, `*Coordinator`, `*Service`.
- **Async:** use `async/await` with `Task {}`; do not block the main thread.
  Network calls live in Services and are `async throws`.
- **State exposure:** `@Published private(set)` so Views can read but only the
  ViewModel mutates.
- **Errors:** surface user-facing errors as a dedicated state case
  (`enum LoadState { case idle, loading, loaded(T), failed(AppError) }`), not
  via `print`.

## Anti-patterns (review will flag these)

- Networking or `URLSession` calls inside a `View`.
- Navigation (`NavigationLink`/`push`) decided inside a View instead of a Coordinator.
- Singletons (`Service.shared`) reached for inside a ViewModel instead of injected.
- Hardcoded colors/spacing instead of DesignSystem tokens.
- A new ViewModel with no corresponding test in `AppTests/`.
