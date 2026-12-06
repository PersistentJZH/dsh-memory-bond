import AppKit
import AVFoundation
import CoreMedia
import ScreenCaptureKit

final class WindowFrames: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "film.window.frames")
    var latest: CVPixelBuffer?
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let buf = sample.imageBuffer,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              let value = info[.status] as? Int, value == SCFrameStatus.complete.rawValue else { return }
        latest = buf
    }
}
enum CaptureError: Error { case noWindow, noImage, failedWriter }
@main struct WindowFilm {
    @MainActor static func main() async throws {
        _ = NSApplication.shared
        _ = CGMainDisplayID()
        let args = CommandLine.arguments
        guard args.count == 4, let windowID = UInt32(args[1]), let count = Int(args[3]), count > 0 else {
            FileHandle.standardError.write(Data("Usage: window-film <window-id> <new-file.mov> <frame-count>\n".utf8))
            exit(2)
        }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        guard let window = content.windows.first(where: {$0.windowID == windowID}) else { throw CaptureError.noWindow }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let configuration = SCStreamConfiguration()
        let scale = Double(filter.pointPixelScale)
        let crop = CGRect(x: 0, y: 0, width: window.frame.width, height: min(698, window.frame.height))
        configuration.sourceRect = crop
        configuration.width = Int(crop.width * scale)
        configuration.height = Int(crop.height * scale)
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
        configuration.queueDepth = 4
        configuration.ignoreShadowsSingleWindow = true
        configuration.showsCursor = false
        configuration.pixelFormat = kCVPixelFormatType_32BGRA
        configuration.colorSpaceName = CGColorSpace.itur_709
        let frames = WindowFrames()
        let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
        try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: frames.queue)
        try await stream.startCapture()
        for _ in 0..<80 {
            if frames.queue.sync(execute: {frames.latest != nil}) {break}
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        guard let first = frames.queue.sync(execute: {frames.latest}) else {throw CaptureError.noImage}
        let width = CVPixelBufferGetWidth(first), height = CVPixelBufferGetHeight(first)
        let output = try AVAssetWriter(outputURL: URL(fileURLWithPath: args[2]), fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.proRes4444, AVVideoWidthKey: width, AVVideoHeightKey: height,
            AVVideoColorPropertiesKey: [AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
                                       AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
                                       AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2]
        ])
        input.expectsMediaDataInRealTime = true
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        guard output.canAdd(input) else {throw CaptureError.failedWriter}
        output.add(input)
        guard output.startWriting() else {throw output.error ?? CaptureError.failedWriter}
        output.startSession(atSourceTime: .zero)
        let start = ProcessInfo.processInfo.systemUptime
        for n in 0..<count {
            let wait = start + Double(n) / 30 - ProcessInfo.processInfo.systemUptime
            if wait > 0 { try await Task.sleep(nanoseconds: UInt64(wait * 1e9)) }
            while !input.isReadyForMoreMediaData {
                if output.status == .failed {throw output.error ?? CaptureError.failedWriter}
                try await Task.sleep(nanoseconds: 1_000_000)
            }
            let next = frames.queue.sync { frames.latest ?? first }
            guard adaptor.append(next, withPresentationTime: CMTime(value: Int64(n), timescale: 30)) else {
                throw output.error ?? CaptureError.failedWriter
            }
        }
        output.endSession(atSourceTime: CMTime(value: Int64(count), timescale: 30))
        input.markAsFinished()
        await output.finishWriting()
        try await stream.stopCapture()
        guard output.status == .completed else {throw output.error ?? CaptureError.failedWriter}
        print("Native capture \(width) × \(height), \(count) frames.")
    }
}
