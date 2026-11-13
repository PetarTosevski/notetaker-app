/* global AudioWorkletProcessor, registerProcessor */
// Runs on the audio thread: forwards each 128-sample block of the first
// input channel to the main thread, where PcmFramer batches it.
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice());
    return true;
  }
}
registerProcessor("pcm-capture", PcmCapture);
