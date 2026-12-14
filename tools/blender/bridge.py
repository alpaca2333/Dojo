"""Project-local Blender jobs. Only run reviewed scripts; this is not a sandbox."""
import argparse
import asyncio
from pathlib import Path
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parents[1]
JOBS = ROOT / '.tmp/blender'
BLENDER = ROOT / '.dojo/blender/blender-4.5.17-linux-x64/blender'


def run_blender(script: str) -> str:
    """Run a trusted repo-relative .py file under .tmp/blender or tools/blender. Full user privileges. Save state explicitly."""
    path = (ROOT / script).resolve(strict=True)
    if not (path.is_relative_to(JOBS) or path.is_relative_to(TOOLS)) or path.suffix != '.py' or not path.is_file():
        raise ValueError('Expected a .py file in .tmp/blender/ or tools/blender/')
    with tempfile.NamedTemporaryFile(dir=JOBS, suffix='.log', delete=False) as log:
        try:
            proc = subprocess.run(
                [BLENDER, '-b', '--factory-startup', '--disable-autoexec', '-t', '6',
                 '--python-exit-code', '1', '-P', path], cwd=ROOT, stdout=log,
                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=300,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f'Blender timed out: {log.name}') from exc
        log.seek(max(0, log.tell() - 3000))
        message = f'Log: {log.name}\n' + log.read().decode(errors='replace')
    if proc.returncode:
        raise RuntimeError(message)
    return message


def serve():
    from mcp.server.fastmcp import FastMCP
    server = FastMCP('dojo-blender')
    server.tool()(run_blender)
    server.run(transport='stdio')


async def verify():
    from mcp import ClientSession, StdioServerParameters
    from mcp.client.stdio import stdio_client
    params = StdioServerParameters(command=sys.executable, args=[__file__, 'serve'],
                                   env={'TMPDIR': str(JOBS)})
    async with stdio_client(params) as streams, ClientSession(*streams) as client:
        await client.initialize()
        if 'run_blender' not in [tool.name for tool in (await client.list_tools()).tools]:
            raise RuntimeError('Missing run_blender tool')
        result = await client.call_tool('run_blender', {'script': 'tools/blender/smoke.py'})
        print(result.content[0].text)
        if result.isError or 'BLENDER_SMOKE_OK' not in result.content[0].text:
            raise RuntimeError('Blender smoke test failed')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('serve')
    commands.add_parser('verify')
    commands.add_parser('run').add_argument('script')
    args = parser.parse_args()
    if args.command == 'serve':
        serve()
    elif args.command == 'verify':
        asyncio.run(verify())
    else:
        print(run_blender(args.script))
