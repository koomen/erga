data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_default_tags" "current" {}

locals {
  celld_port            = 8080
  private_agent_port    = 8082
  alb_idle_timeout_secs = 25
  alb_cookie_prefix     = "AWSELBAuthSessionCookie"
  alb_ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
  cloudfront_zone_id    = "Z2FDTNDATAQYW2"
  cloudfront_no_cache   = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
  pages_no_origin       = "no-origin.invalid"
  pages_sw_path         = "/erga-sw.js"

  common_tags = merge(var.tags, {
    erga = var.stack
  })

  # EBS volumes do not inherit provider default_tags automatically from aws_instance.
  volume_base_tags = merge(data.aws_default_tags.current.tags, local.common_tags)

  param_folder = "/erga/${var.stack}"

  pages_inline = jsondecode(file("${path.module}/generated/pages-inline.json"))
  app_origin   = "https://${var.app_host}"

  # Hostnames contain only ASCII [a-z0-9.-], so jsonencode matches gate/build.ts jsonInScript.
  app_origin_json = jsonencode(local.app_origin)
  loader_script   = "${local.pages_inline.loader_fn}(${local.app_origin_json});"
  loader_hash     = base64sha256(local.loader_script)
  loader_csp      = "default-src 'none'; script-src 'sha256-${local.loader_hash}'; style-src 'unsafe-inline'; worker-src 'self'; frame-ancestors ${local.app_origin}"
  loader_html     = "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Erga</title><style>body{max-width:440px;margin:0 auto;padding:96px 24px;font:15px/1.5 system-ui;color-scheme:light dark}h1{margin:0 0 8px;font:600 18px/1.3 system-ui}</style><script>${local.loader_script}</script>"
  clear_html      = "<!doctype html><script>(async () => { const sw = navigator.serviceWorker; try { sw.controller.postMessage({ type: \"erga-pf-clear\" }); } catch {} try { for (const name of await caches.keys()) await caches.delete(name); } catch {} try { for (const reg of await sw.getRegistrations()) await reg.unregister(); } catch {} parent.postMessage({ type: \"erga-cleared\" }, ${local.app_origin_json}); })();</script>"

  gate_pages_code = templatefile("${path.module}/templates/gate-pages.js.tftpl", {
    loader_html_sq  = "'${replace(replace(replace(replace(local.loader_html, "\\", "\\\\"), "'", "\\'"), "\n", "\\n"), "\r", "\\r")}'"
    clear_html_sq   = "'${replace(replace(replace(replace(local.clear_html, "\\", "\\\\"), "'", "\\'"), "\n", "\\n"), "\r", "\\r")}'"
    pages_vary_sq   = "'${replace(replace(replace(replace(local.pages_inline.pages_vary, "\\", "\\\\"), "'", "\\'"), "\n", "\\n"), "\r", "\\r")}'"
    clear_csp_json  = jsonencode("frame-ancestors ${local.app_origin}")
    loader_csp_json = jsonencode(local.loader_csp)
  })

  gate_pages_sw_code = templatefile("${path.module}/templates/gate-pages-sw.js.tftpl", {
    sw_script_sq  = "'${replace(replace(replace(replace(local.pages_inline.sw_script, "\\", "\\\\"), "'", "\\'"), "\n", "\\n"), "\r", "\\r")}'"
    pages_vary_sq = "'${replace(replace(replace(replace(local.pages_inline.pages_vary, "\\", "\\\\"), "'", "\\'"), "\n", "\\n"), "\r", "\\r")}'"
  })
}
