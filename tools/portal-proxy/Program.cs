using System.Net;
using System.Security.Cryptography.X509Certificates;
using Microsoft.AspNetCore.Http.Features;

var rawOrigin = Environment.GetEnvironmentVariable("EMAP_LOCAL_PROXY_ORIGIN");
if (!Uri.TryCreate(rawOrigin, UriKind.Absolute, out var origin) ||
    origin.Scheme != "https" || origin.Host != "localhost" ||
    !string.Equals(rawOrigin, origin.GetLeftPart(UriPartial.Authority), StringComparison.Ordinal))
{
    throw new InvalidOperationException("A canonical localhost HTTPS origin is required.");
}

if (!int.TryParse(Environment.GetEnvironmentVariable("EMAP_LOCAL_PROXY_BACKEND_PORT"), out var internalPort)
    || internalPort < 1024 || internalPort > 65535 || internalPort == origin.Port)
{
    throw new InvalidOperationException("Invalid local Portal backend port.");
}

var thumbprint = Environment.GetEnvironmentVariable("EMAP_LOCAL_PROXY_CERT_THUMBPRINT");
if (thumbprint is null || thumbprint.Length != 40 || !thumbprint.All(Uri.IsHexDigit))
{
    throw new InvalidOperationException("A certificate thumbprint is required.");
}

var originHost = origin.Authority;
var upstream = $"http://127.0.0.2:{internalPort}";
using var store = new X509Store(StoreName.My, StoreLocation.LocalMachine);
store.Open(OpenFlags.ReadOnly);
using var certificate = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint, true)
    .OfType<X509Certificate2>().Single();
if (!certificate.HasPrivateKey || certificate.GetNameInfo(X509NameType.DnsName, false) != origin.Host)
{
    throw new InvalidOperationException("Trusted localhost certificate is unavailable.");
}
var builder = WebApplication.CreateBuilder(args);
builder.Logging.ClearProviders();
builder.WebHost.ConfigureKestrel(k => {
    k.AddServerHeader = false;
    k.Limits.MaxRequestBodySize = null;
    k.Listen(IPAddress.Loopback, origin.Port, l => l.UseHttps(certificate));
});
var app = builder.Build();
using var client = new HttpClient(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false }) { Timeout = Timeout.InfiniteTimeSpan };
var excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "TE", "Trailer", "Transfer-Encoding", "Upgrade", "Host", "Forwarded", "X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port", "Content-Length" };
app.Run(async context => {
    if (context.Request.Host.Value != originHost) { context.Response.StatusCode = 403; return; }
    var rawTarget = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
    if (string.IsNullOrEmpty(rawTarget) || !rawTarget.StartsWith('/') || rawTarget.StartsWith("//") || rawTarget.Contains('\\')) { context.Response.StatusCode = 400; return; }
    using var request = new HttpRequestMessage(new HttpMethod(context.Request.Method), upstream + rawTarget);
    if (context.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody == true) request.Content = new StreamContent(context.Request.Body);
    var connectionHeaders = context.Request.Headers.Connection.ToString().Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
    foreach (var header in context.Request.Headers) {
        if (excluded.Contains(header.Key) || connectionHeaders.Contains(header.Key, StringComparer.OrdinalIgnoreCase)) continue;
        if (!request.Headers.TryAddWithoutValidation(header.Key, header.Value.ToArray())) request.Content?.Headers.TryAddWithoutValidation(header.Key, header.Value.ToArray());
    }
    request.Headers.Host = originHost;
    request.Headers.TryAddWithoutValidation("X-Forwarded-Proto", "https");
    request.Headers.TryAddWithoutValidation("X-Forwarded-For", "127.0.0.1");
    if (request.Content != null && context.Request.ContentLength.HasValue) request.Content.Headers.ContentLength = context.Request.ContentLength;
    try {
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, context.RequestAborted);
        context.Response.StatusCode = (int)response.StatusCode;
        var responseExcluded = new HashSet<string>(excluded, StringComparer.OrdinalIgnoreCase);
        if (response.Headers.TryGetValues("Connection", out var responseConnections)) foreach (var value in responseConnections) foreach (var name in value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)) responseExcluded.Add(name);
        foreach (var header in response.Headers.Concat(response.Content.Headers)) if (!responseExcluded.Contains(header.Key)) context.Response.Headers[header.Key] = header.Value.ToArray();
        if (response.Content.Headers.ContentLength.HasValue) context.Response.ContentLength = response.Content.Headers.ContentLength;
        if (!HttpMethods.IsHead(context.Request.Method)) await response.Content.CopyToAsync(context.Response.Body, context.RequestAborted);
    } catch (HttpRequestException) when (!context.Response.HasStarted) { context.Response.StatusCode = 502; await context.Response.WriteAsync("Local Portal backend unavailable."); }
});
app.Run();
