use axum::{
    Router,
    http::header,
    response::{Html, IntoResponse},
    routing::get,
};

const IMMUTABLE: &str = "public, max-age=31536000, immutable";

pub(super) fn routes<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/outline", get(page))
        .route(
            "/outline/outline.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../../docs/outline/outline.css"),
                )
            }),
        )
        .route(
            "/outline/app.js",
            get(|| async { crate::script(include_str!("../../docs/outline/app.js")) }),
        )
        .route(
            "/outline/account.js",
            get(|| async { crate::script(include_str!("../../docs/outline/account.js")) }),
        )
        .route(
            "/outline/contributors.js",
            get(|| async { crate::script(include_str!("../../docs/outline/contributors.js")) }),
        )
        .route(
            "/outline/presence.js",
            get(|| async { crate::script(include_str!("../../docs/outline/presence.js")) }),
        )
        .route(
            "/outline/identity.js",
            get(|| async { crate::script(include_str!("../../docs/outline/identity.js")) }),
        )
        .route(
            "/outline/mediawiki.js",
            get(|| async { crate::script(include_str!("../../docs/outline/mediawiki.js")) }),
        )
        .route(
            "/outline/history.js",
            get(|| async { crate::script(include_str!("../../docs/outline/history.js")) }),
        )
        .route(
            "/outline/search.js",
            get(|| async { crate::script(include_str!("../../docs/outline/search.js")) }),
        )
        .route(
            "/outline/selection.js",
            get(|| async { crate::script(include_str!("../../docs/outline/selection.js")) }),
        )
        .route(
            "/outline/sync.js",
            get(|| async { crate::script(include_str!("../../docs/outline/sync.js")) }),
        )
        .route(
            "/outline/markdown.js",
            get(|| async { crate::script(include_str!("../../docs/outline/markdown.js")) }),
        )
        .route(
            "/outline/highlight-11.11.1/common.js",
            get(|| async {
                (
                    [(header::CACHE_CONTROL, IMMUTABLE)],
                    crate::script(include_str!(
                        "../../docs/outline/highlight-11.11.1/common.js"
                    )),
                )
            }),
        )
        .route(
            "/outline/highlight-11.11.1/LICENSE",
            get(|| async { include_str!("../../docs/outline/highlight-11.11.1/LICENSE") }),
        )
        .route(
            "/outline/loro-1.21.3/loro.js",
            get(|| async {
                (
                    [(header::CACHE_CONTROL, IMMUTABLE)],
                    crate::script(include_str!("../../docs/outline/loro-1.21.3/loro.js")),
                )
            }),
        )
        .route(
            "/outline/loro-1.21.3/loro_wasm_bg.wasm",
            get(|| async {
                (
                    [
                        (header::CONTENT_TYPE, "application/wasm"),
                        (header::CACHE_CONTROL, IMMUTABLE),
                    ],
                    include_bytes!("../../docs/outline/loro-1.21.3/loro_wasm_bg.wasm").as_slice(),
                )
            }),
        )
        .route(
            "/outline/inter.woff2",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "font/woff2")],
                    include_bytes!("../../docs/outline/inter.woff2").as_slice(),
                )
            }),
        )
        .route(
            "/outline/loro-1.21.3/LICENSE",
            get(|| async { include_str!("../../docs/outline/loro-1.21.3/LICENSE") }),
        )
        .route(
            "/outline/LICENSE.inter",
            get(|| async { include_str!("../../docs/outline/LICENSE.inter") }),
        )
}

async fn page() -> impl IntoResponse {
    (
        [
            (header::REFERRER_POLICY, "no-referrer"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self' data: https: http:; connect-src 'self' wss://cc.me; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
            ),
        ],
        Html(include_str!("../../docs/outline/index.html")),
    )
}
