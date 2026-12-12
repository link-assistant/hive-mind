"""Handle synthetic Gemini CONNECT tunnels without a real upstream."""
import ssl


def handle_gemini_tunnel(handler, context, errors):
    handler.close_connection = True
    try:
        handler.send_response(200)
        handler.end_headers()
        handler.wfile.flush()
        secure = context.wrap_socket(handler.connection, server_side=True)
    except (BrokenPipeError, ConnectionResetError, ssl.SSLEOFError):
        # A canceled preconnect has no provider request to validate.
        return
    except OSError as error:
        errors.append('ProxyHandshake:' + type(error).__name__)
        return
    try:
        with secure:
            type(handler)(secure, handler.client_address, handler.server)
    except OSError as error:
        errors.append('ProviderTransport:' + type(error).__name__)
