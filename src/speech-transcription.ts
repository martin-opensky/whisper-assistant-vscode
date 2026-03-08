import * as vscode from 'vscode';
import { exec, execSync, ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import OpenAI from 'openai';

const execAsync = promisify(exec);

interface Segment {
  id: number;
  seek: number;
  start: number;
  end: number;
  text: string;
  tokens: number[];
  temperature: number;
}

export interface Transcription {
  text: string;
  segments: Segment[];
  language: string;
}

export type WhisperModel = 'whisper-1' | 'whisper-large-v3-turbo';

type ApiProvider = 'localhost' | 'openai' | 'groq';

interface ApiConfig {
  baseURL: string;
  apiKey: string;
}

const PROVIDER_MODELS: Record<ApiProvider, WhisperModel> = {
  openai: 'whisper-1',
  groq: 'whisper-large-v3-turbo',
  localhost: 'whisper-1', // default to OpenAI model for localhost
};

class SpeechTranscription {
  private fileName: string = 'recording';
  private recordingProcess: ChildProcess | null = null;
  private tempDir: string;

  constructor(
    private storagePath: string,
    private outputChannel: vscode.OutputChannel,
  ) {
    // Create a temp directory within the storage path
    this.tempDir = path.join(this.storagePath, 'temp');
    if (!fs.existsSync(this.tempDir)) {
      fs.mkdirSync(this.tempDir, { recursive: true });
    }
  }

  private getApiConfig(): ApiConfig {
    const config = vscode.workspace.getConfiguration('whisper-assistant');
    const provider = config.get<ApiProvider>('apiProvider') || 'localhost';

    const apiKey = config.get<string>('apiKey');
    if (!apiKey) {
      vscode.window.showErrorMessage(
        `Whisper Assistant: API key not configured for ${provider}. Please set the API key in settings.`,
      );
      throw new Error(`API key not configured for ${provider}`);
    }

    const baseURLs: Record<ApiProvider, string> = {
      localhost:
        (config.get('customEndpoint') || 'http://localhost:4444') + '/v1',
      openai: 'https://api.openai.com/v1',
      groq: 'https://api.groq.com/openai/v1',
    };

    return {
      baseURL: baseURLs[provider],
      apiKey,
    };
  }

  async checkIfInstalled(command: string): Promise<boolean> {
    try {
      await execAsync(`${command} --help`);
      return true;
    } catch (error) {
      return false;
    }
  }

  getOutputDir(): string {
    return this.storagePath;
  }

  startRecording(): boolean {
    try {
      // Ensure temp directory exists
      if (!fs.existsSync(this.tempDir)) {
        fs.mkdirSync(this.tempDir, { recursive: true });
      }

      const outputPath = path.join(this.tempDir, `${this.fileName}.wav`);

      // Check for custom recording command first
      const config = vscode.workspace.getConfiguration('whisper-assistant');
      const customCommand = config.get<string>('customRecordingCommand') || '';

      if (customCommand.trim()) {
        this.outputChannel.appendLine(
          'Whisper Assistant: Using custom recording command',
        );
        return this.startCustomRecording(outputPath, customCommand);
      } else {
        this.outputChannel.appendLine(
          'Whisper Assistant: Using sox for recording (default)',
        );
        this.startSoxRecording(outputPath);
        return true;
      }
    } catch (error) {
      this.outputChannel.appendLine(`Whisper Assistant: error: ${error}`);
      return false;
    }
  }

  private startCustomRecording(
    outputPath: string,
    customCommand: string,
  ): boolean {
    // Validate that the command contains the required placeholder
    if (!customCommand.includes('$AUDIO_FILE')) {
      vscode.window.showErrorMessage(
        'Whisper Assistant: Custom recording command must include $AUDIO_FILE placeholder. Example: ffmpeg -f avfoundation -i :1 -ac 1 -ar 16000 -sample_fmt s16 $AUDIO_FILE',
      );
      return false;
    }

    // Replace the placeholder with the actual output path (quoted to handle spaces)
    const command = customCommand.replace(/\$AUDIO_FILE/g, `"${outputPath}"`);

    this.outputChannel.appendLine(
      `Whisper Assistant: Executing custom command: ${command}`,
    );

    // Parse command into executable and arguments, respecting quoted strings.
    // This avoids shell interpretation issues (especially on Windows with
    // paths containing spaces or special characters like parentheses).
    const args: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < command.length; i++) {
      const ch = command[i];
      if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ' ' && !inQuotes) {
        if (current.length > 0) {
          args.push(current);
          current = '';
        }
      } else {
        current += ch;
      }
    }
    if (current.length > 0) {
      args.push(current);
    }

    const executable = args[0];
    const execArgs = args.slice(1);

    this.outputChannel.appendLine(
      `Whisper Assistant: Spawning ${executable} with args: ${JSON.stringify(execArgs)}`,
    );

    this.recordingProcess = spawn(executable, execArgs);
    this.setupProcessHandlers();
    return true;
  }

  private spawnWithShell(command: string): ChildProcess {
    const platform = process.platform;

    switch (platform) {
      case 'win32':
        // Use cmd.exe on Windows
        return spawn('cmd', ['/c', command]);

      case 'darwin':
      case 'linux':
      default:
        // Use sh on Unix-like systems (macOS, Linux, etc.)
        return spawn('sh', ['-c', command]);
    }
  }

  private startSoxRecording(outputPath: string): void {
    try {
      this.recordingProcess = spawn('sox', [
        '-d',
        '-b',
        '16',
        '-e',
        'signed',
        '-c',
        '1',
        '-r',
        '16k',
        outputPath,
      ]);
      this.setupProcessHandlers();
    } catch (error) {
      this.outputChannel.appendLine(
        `Whisper Assistant: Error starting sox recording: ${error}`,
      );
      vscode.window.showErrorMessage(
        'Whisper Assistant: Failed to start sox recording. Please ensure sox is installed.',
      );
      throw error; // Re-throw so startRecording() can return false
    }
  }

  private setupProcessHandlers(): void {
    if (this.recordingProcess) {
      // Only show initial configuration
      let initialConfigShown = false;

      this.recordingProcess.stderr?.on('data', (data) => {
        const message = data.toString();
        // Only show the initial configuration message
        if (!initialConfigShown && message.includes('Input File')) {
          this.outputChannel.appendLine(
            `Whisper Assistant: Configuration: ${message.trim()}`,
          );
          initialConfigShown = true;
        }
      });

      this.recordingProcess.stdout?.on('data', (data) => {
        this.outputChannel.appendLine(`Whisper Assistant: stdout: ${data}`);
      });

      this.recordingProcess.on('close', (code) => {
        if (code !== 0) {
          this.outputChannel.appendLine(
            `Whisper Assistant: Recording process exited with code ${code}`,
          );
        }
      });
    }
  }

  async stopRecording(): Promise<void> {
    if (!this.recordingProcess) {
      this.outputChannel.appendLine(
        'Whisper Assistant: No recording process found',
      );
      return;
    }

    this.outputChannel.appendLine(
      'Whisper Assistant: Stopping recording gracefully',
    );

    const proc = this.recordingProcess;

    // On Windows, SIGINT doesn't work with spawn() (no shell).
    // Send 'q' to ffmpeg's stdin for a graceful stop instead.
    if (process.platform === 'win32' && proc.stdin) {
      try {
        proc.stdin.write('q');
        proc.stdin.end();
      } catch (e) {
        this.outputChannel.appendLine(
          `Whisper Assistant: stdin write failed: ${e}`,
        );
      }
    } else {
      proc.kill('SIGINT');
    }

    // Wait for graceful shutdown
    const exited = await new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => resolve(false), 1000);
      proc.on('exit', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });

    // Force kill if still running
    if (!exited) {
      this.outputChannel.appendLine(
        'Whisper Assistant: Force stopping recording process',
      );
      try {
        if (process.platform === 'win32' && proc.pid) {
          execSync(`taskkill /F /T /PID ${proc.pid}`, { timeout: 3000 });
        } else {
          proc.kill('SIGKILL');
        }
      } catch (e) {
        this.outputChannel.appendLine(
          `Whisper Assistant: Force kill error: ${e}`,
        );
      }
    }

    this.recordingProcess = null;
  }

  async transcribeRecording(): Promise<Transcription | undefined> {
    const config = vscode.workspace.getConfiguration('whisper-assistant');
    const provider = config.get<ApiProvider>('apiProvider') || 'localhost';

    let apiConfig: ApiConfig;
    try {
      apiConfig = this.getApiConfig();
    } catch (error) {
      // getApiConfig already shows a user error message, just return
      return undefined;
    }

    try {
      this.outputChannel.appendLine(
        `Whisper Assistant: Transcribing recording using ${provider} API`,
      );

      const audioFilePath = path.join(this.tempDir, `${this.fileName}.wav`);
      const audioFile = fs.createReadStream(audioFilePath);

      // Get the configured model or fall back to provider default
      const configuredModel = config.get<string | null>('model');
      const model = configuredModel ?? PROVIDER_MODELS[provider];
      const language = config.get<string>('language') || 'en';

      this.outputChannel.appendLine(
        `Whisper Assistant: Using model ${model} for ${provider} (language: ${language})`,
      );

      const openai = new OpenAI({
        baseURL: apiConfig.baseURL,
        apiKey: apiConfig.apiKey,
        maxRetries: 0,
        timeout: 30 * 1000,
      });

      if (!openai) {
        vscode.window.showErrorMessage(
          'Whisper Assistant: Failed to initialize OpenAI client. Please check your API configuration.',
        );
        audioFile.destroy();
        return undefined;
      }

      let transcription;
      try {
        transcription = await openai.audio.transcriptions.create({
          file: audioFile,
          model: model,
          language: language,
          // eslint-disable-next-line @typescript-eslint/naming-convention
          response_format: 'verbose_json',
        });
      } finally {
        audioFile.destroy();
      }

      // Convert response to our Transcription interface
      const result: Transcription = {
        text: transcription.text,
        segments:
          transcription.segments?.map((seg) => ({
            id: seg.id,
            seek: 0,
            start: seg.start,
            end: seg.end,
            text: seg.text,
            tokens: [],
            temperature: 0,
          })) ?? [],
        language: transcription.language,
      };

      // Save transcription to storage path
      await fs.promises.writeFile(
        path.join(this.tempDir, `${this.fileName}.json`),
        JSON.stringify(result, null, 2),
      );

      this.outputChannel.appendLine(
        `Whisper Assistant: Transcription: ${result.text}`,
      );

      if (result?.text?.length === 0) {
        return undefined;
      }

      return result;
    } catch (error) {
      // Log the error to output channel
      this.outputChannel.appendLine(
        `Whisper Assistant: error: ${error} (apiConfig.baseURL: ${apiConfig.baseURL})`,
      );

      if (provider === 'localhost') {
        vscode.window.showErrorMessage(
          'Whisper Assistant: Ensure local Whisper server is running.',
        );
      } else if (error instanceof Error) {
        // Format the error message to be more user-friendly
        const errorMessage = error.message
          .replace(/\bError\b/i, '') // Remove redundant "Error" word
          .trim();

        vscode.window.showErrorMessage(`Whisper Assistant: ${errorMessage}`);
      }

      return undefined;
    }
  }

  async deleteFiles(): Promise<void> {
    const wavFile = path.join(this.tempDir, `${this.fileName}.wav`);
    const jsonFile = path.join(this.tempDir, `${this.fileName}.json`);

    for (const file of [wavFile, jsonFile]) {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          if (fs.existsSync(file)) {
            fs.unlinkSync(file);
          }
          break;
        } catch (error: any) {
          if (error.code === 'EBUSY' && attempt < 4) {
            this.outputChannel.appendLine(
              `Whisper Assistant: File busy, retrying delete (${attempt + 1}/5)...`,
            );
            await new Promise((r) => setTimeout(r, 500));
          } else {
            this.outputChannel.appendLine(
              `Whisper Assistant: Error deleting file: ${error}`,
            );
            break;
          }
        }
      }
    }
  }

  // Add cleanup method for extension deactivation
  cleanup(): void {
    try {
      if (fs.existsSync(this.tempDir)) {
        fs.rmSync(this.tempDir, { recursive: true, force: true });
      }
    } catch (error) {
      this.outputChannel.appendLine(
        `Whisper Assistant: Error cleaning up: ${error}`,
      );
    }
  }
}

export default SpeechTranscription;
