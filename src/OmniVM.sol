// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import { OApp, Origin, MessagingFee } from "@layerzerolabs/lz-evm-oapp-v2/contracts/oapp/OApp.sol";
import { ReentrancyGuard } from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import { IERC20 } from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import { SafeERC20 } from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { EIP712 } from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import { ECDSA } from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";

contract OmniVM is OApp, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    // EIP-1153 transient storage slots for cross-chain caller context
    bytes32 private constant SENDER_SLOT = keccak256("omnivm.transient.sender");
    bytes32 private constant ORIGIN_SLOT = keccak256("omnivm.transient.origin");

    address public constant NATIVE_ETH_SENTINEL = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint256 public constant MAX_INSTRUCTIONS = 32;
    uint256 public constant MAX_UINT128 = type(uint128).max;
    uint256 public constant REFUND_GAS_STIPEND = 50_000;

    bytes32 public constant INSTRUCTION_TYPEHASH =
        keccak256("Instruction(address target,uint256 value,bytes payload)");

    bytes32 public constant BATCH_DISPATCH_INTENT_TYPEHASH =
        keccak256(
            "BatchDispatchIntent(address sender,address refundRecipient,uint32 srcEid,uint32 dstEid,Instruction[] instructions,uint256 totalNativeValue,bytes options,uint256 nonce,uint256 deadline)Instruction(address target,uint256 value,bytes payload)"
        );

    struct Instruction {
        address target;
        uint256 value;
        bytes payload;
    }

    struct BatchDispatchIntent {
        address sender;
        address refundRecipient;
        uint32 srcEid;
        uint32 dstEid;
        Instruction[] instructions;
        uint256 totalNativeValue;
        bytes options;
        uint256 nonce;
        uint256 deadline;
    }

    struct OutcomeIntent {
        address sender;
        address recipient;
        uint32 srcEid;
        uint32 dstEid;
        address inputToken;
        uint256 inputAmount;
        address outputToken;
        uint256 minOutputAmount;
        address postHookTarget;
        uint256 postHookValue;
        bytes postHookPayload;
        uint256 nonce;
        uint256 deadline;
    }

    struct EscrowRecord {
        address user;
        address token;
        uint256 amount;
        uint256 deadline;
        bool settled;
        bool exists;
    }

    mapping(address => uint256) public nonces;
    mapping(bytes32 => EscrowRecord) public escrows;
    mapping(bytes32 => bool) public fulfilledIntents;
    mapping(address => uint256) public claimableNative;

    uint256 public totalEscrowedNative;
    uint256 public totalClaimableNative;

    event BatchDispatched(
        uint32 indexed dstEid,
        bytes32 indexed guid,
        address indexed sender,
        address refundRecipient,
        uint256 instructionCount,
        uint256 totalNativeValue
    );

    event BatchExecuted(
        uint32 indexed srcEid,
        bytes32 indexed guid,
        address indexed originalSender,
        uint256 instructionCount
    );

    event OutcomeIntentOpened(
        bytes32 indexed intentId,
        address indexed user,
        address token,
        uint256 amount,
        uint256 deadline
    );

    event OutcomeIntentFulfilled(
        bytes32 indexed intentId,
        address indexed solver,
        address indexed recipient,
        address outputToken,
        uint256 outputAmount
    );

    event IntentEscrowSettled(
        bytes32 indexed intentId,
        address indexed recipient,
        address token,
        uint256 amount
    );

    event NativeClaimQueued(address indexed account, uint256 amount);
    event NativeClaimed(address indexed account, uint256 amount);
    event StuckNativeRescued(address indexed owner, uint256 amount);

    error RestrictedTarget(address target);
    error InsufficientPayment(uint256 required, uint256 provided);
    error InvalidBatchSize(uint256 count, uint256 max);
    error ValueExceedsUint128(uint256 value);
    error InsufficientMsgValue(uint256 required, uint256 remaining);
    error InvalidRefundRecipient();
    error SignatureExpired(uint256 deadline, uint256 currentTimestamp);
    error InvalidIntentSignature();
    error IntentAlreadyFulfilled(bytes32 intentId);
    error IntentAlreadyExists(bytes32 intentId);
    error InvalidEndpointId(uint32 expected, uint32 provided);
    error InvalidEscrowState(bytes32 intentId);
    error EscrowNotExpired(uint256 deadline, uint256 currentTimestamp);
    error InsufficientSolverOutput(uint256 received, uint256 required);
    error TransferFailed();

    constructor(address _endpoint, address _delegate) OApp(_endpoint, _delegate) Ownable(_delegate) EIP712("OmniVM", "1") {}

    function xMsgSender() external view returns (address sender) {
        bytes32 slot = SENDER_SLOT;
        assembly {
            sender := tload(slot)
        }
    }

    function xMsgOrigin() external view returns (uint32 origin) {
        bytes32 slot = ORIGIN_SLOT;
        uint32 val;
        assembly {
            val := tload(slot)
        }
        return val;
    }

    function _computeIntentId(OutcomeIntent calldata _intent) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                _intent.sender,
                _intent.recipient,
                _intent.srcEid,
                _intent.dstEid,
                _intent.inputToken,
                _intent.inputAmount,
                _intent.outputToken,
                _intent.minOutputAmount,
                _intent.postHookTarget,
                _intent.postHookValue,
                keccak256(_intent.postHookPayload),
                _intent.nonce,
                _intent.deadline
            )
        );
    }


    function _encodeBatchMessage(
        address _originalSender,
        address _refundRecipient,
        Instruction[] calldata _instructions
    ) internal pure returns (bytes memory) {
        return abi.encode(_originalSender, _refundRecipient, _instructions);
    }

    function quoteBatch(
        uint32 _dstEid,
        address _refundRecipient,
        Instruction[] calldata _instructions,
        bytes calldata _options,
        bool _payInLzToken
    ) external view returns (MessagingFee memory fee) {
        if (_refundRecipient == address(0)) revert InvalidRefundRecipient();
        _validateInstructionsAndSum(_instructions);
        bytes memory message = _encodeBatchMessage(msg.sender, _refundRecipient, _instructions);
        return _quote(_dstEid, message, _options, _payInLzToken);
    }

    function dispatchBatch(
        uint32 _dstEid,
        address _refundRecipient,
        Instruction[] calldata _instructions,
        bytes calldata _options
    ) external payable nonReentrant returns (bytes32 guid) {
        if (_refundRecipient == address(0)) revert InvalidRefundRecipient();
        uint256 len = _instructions.length;
        if (len == 0 || len > MAX_INSTRUCTIONS) revert InvalidBatchSize(len, MAX_INSTRUCTIONS);

        uint256 totalInstValue = _validateInstructionsAndSum(_instructions);
        if (totalInstValue > MAX_UINT128) revert ValueExceedsUint128(totalInstValue);

        bytes memory message = _encodeBatchMessage(msg.sender, _refundRecipient, _instructions);
        MessagingFee memory fee = _quote(_dstEid, message, _options, false);

        uint256 requiredTotal = fee.nativeFee + totalInstValue;
        if (msg.value < requiredTotal) revert InsufficientPayment(requiredTotal, msg.value);

        uint256 refundAmount = msg.value - requiredTotal;

        guid = _lzSend(
            _dstEid,
            message,
            _options,
            MessagingFee(fee.nativeFee, 0),
            payable(_refundRecipient)
        ).guid;

        emit BatchDispatched(_dstEid, guid, msg.sender, _refundRecipient, len, totalInstValue);

        if (refundAmount > 0) {
            _sendOrQueueNative(_refundRecipient, refundAmount);
        }
    }

    function dispatchBatchWithSig(
        address _sender,
        address _refundRecipient,
        uint32 _dstEid,
        Instruction[] calldata _instructions,
        bytes calldata _options,
        uint256 _deadline,
        bytes calldata _signature
    ) external payable nonReentrant returns (bytes32 guid) {
        if (_sender == address(0)) revert RestrictedTarget(address(0));
        if (_refundRecipient == address(0)) revert InvalidRefundRecipient();
        if (block.timestamp > _deadline) revert SignatureExpired(_deadline, block.timestamp);

        uint256 len = _instructions.length;
        if (len == 0 || len > MAX_INSTRUCTIONS) revert InvalidBatchSize(len, MAX_INSTRUCTIONS);

        uint256 totalInstValue = _validateInstructionsAndSum(_instructions);
        if (totalInstValue > MAX_UINT128) revert ValueExceedsUint128(totalInstValue);

        uint256 currentNonce = nonces[_sender];
        bytes32 structHash = keccak256(
            abi.encode(
                BATCH_DISPATCH_INTENT_TYPEHASH,
                _sender,
                _refundRecipient,
                _resolveSrcEid(),
                _dstEid,
                _hashInstructions(_instructions),
                totalInstValue,
                keccak256(_options),
                currentNonce,
                _deadline
            )
        );
        bytes32 digest = _hashTypedDataV4(structHash);
        address recovered = ECDSA.recover(digest, _signature);
        if (recovered != _sender) revert InvalidIntentSignature();

        nonces[_sender] = currentNonce + 1;

        bytes memory message = _encodeBatchMessage(_sender, _refundRecipient, _instructions);
        MessagingFee memory fee = _quote(_dstEid, message, _options, false);

        uint256 requiredTotal = fee.nativeFee + totalInstValue;
        if (msg.value < requiredTotal) revert InsufficientPayment(requiredTotal, msg.value);

        uint256 refundAmount = msg.value - requiredTotal;

        guid = _lzSend(
            _dstEid,
            message,
            _options,
            MessagingFee(fee.nativeFee, 0),
            payable(_refundRecipient)
        ).guid;

        emit BatchDispatched(_dstEid, guid, _sender, _refundRecipient, len, totalInstValue);

        if (refundAmount > 0) {
            _sendOrQueueNative(_refundRecipient, refundAmount);
        }
    }

    function openOutcomeIntent(OutcomeIntent calldata _intent) external payable nonReentrant returns (bytes32 intentId) {
        if (_intent.sender == address(0) || _intent.sender != msg.sender) revert InvalidIntentSignature();
        if (block.timestamp >= _intent.deadline) revert SignatureExpired(_intent.deadline, block.timestamp);

        intentId = _computeIntentId(_intent);
        if (escrows[intentId].exists) revert IntentAlreadyExists(intentId);
        bool isNative = _intent.inputToken == address(0) || _intent.inputToken == NATIVE_ETH_SENTINEL;
        if (isNative) {
            if (msg.value != _intent.inputAmount || _intent.inputAmount == 0) {
                revert InsufficientPayment(_intent.inputAmount, msg.value);
            }
            totalEscrowedNative += _intent.inputAmount;
        } else {
            if (msg.value != 0) revert InsufficientPayment(0, msg.value);
            if (_intent.inputAmount == 0) revert InsufficientPayment(1, 0);
            IERC20(_intent.inputToken).safeTransferFrom(msg.sender, address(this), _intent.inputAmount);
        }

        escrows[intentId] = EscrowRecord({
            user: msg.sender,
            token: isNative ? address(0) : _intent.inputToken,
            amount: _intent.inputAmount,
            deadline: _intent.deadline,
            settled: false,
            exists: true
        });

        emit OutcomeIntentOpened(
            intentId,
            msg.sender,
            isNative ? address(0) : _intent.inputToken,
            _intent.inputAmount,
            _intent.deadline
        );
    }

    function fulfillOutcomeIntent(OutcomeIntent calldata _intent, Instruction[] calldata _route, bytes calldata _options) external payable nonReentrant returns (bytes32 settlementGuid) {
        if (block.timestamp > _intent.deadline) {
            revert SignatureExpired(_intent.deadline, block.timestamp);
        }

        bytes32 intentId = _computeIntentId(_intent);
        if (fulfilledIntents[intentId]) revert IntentAlreadyFulfilled(intentId);
        fulfilledIntents[intentId] = true;

        uint256 beforeBalance = _tokenBalance(_intent.outputToken, _intent.recipient);

        // Execute route without spoofing xMsgSender / xMsgOrigin on untrusted route targets
        uint256 remainingValue = msg.value;
        address lzEndpoint = address(endpoint);
        for (uint256 i = 0; i < _route.length; ) {
            Instruction calldata inst = _route[i];
            if (inst.target == address(this) || inst.target == lzEndpoint || inst.target == address(0)) {
                revert RestrictedTarget(inst.target);
            }
            if (inst.value > 0) {
                if (remainingValue < inst.value) revert InsufficientMsgValue(inst.value, remainingValue);
                unchecked {
                    remainingValue -= inst.value;
                }
            }
            (bool success, bytes memory returnData) = inst.target.call{value: inst.value}(inst.payload);
            if (!success) {
                assembly {
                    revert(add(returnData, 32), mload(returnData))
                }
            }
            unchecked {
                ++i;
            }
        }

        uint256 afterBalance = _tokenBalance(_intent.outputToken, _intent.recipient);
        uint256 received = afterBalance >= beforeBalance ? afterBalance - beforeBalance : 0;
        if (received < _intent.minOutputAmount) {
            revert InsufficientSolverOutput(received, _intent.minOutputAmount);
        }

        // Execute post-hook with authenticated cross-chain sender and origin context
        if (_intent.postHookTarget != address(0)) {
            if (
                _intent.postHookTarget == address(this) ||
                _intent.postHookTarget == lzEndpoint
            ) {
                revert RestrictedTarget(_intent.postHookTarget);
            }
            if (_intent.postHookValue > 0) {
                if (remainingValue < _intent.postHookValue) {
                    revert InsufficientMsgValue(_intent.postHookValue, remainingValue);
                }
                unchecked {
                    remainingValue -= _intent.postHookValue;
                }
            }

            bytes32 senderSlot = SENDER_SLOT;
            bytes32 originSlot = ORIGIN_SLOT;
            address hookSender = _intent.sender;
            uint32 hookOrigin = _intent.srcEid;

            assembly {
                tstore(senderSlot, hookSender)
                tstore(originSlot, hookOrigin)
            }

            (bool hookOk, bytes memory hookReturn) = _intent.postHookTarget.call{value: _intent.postHookValue}(
                _intent.postHookPayload
            );

            assembly {
                tstore(senderSlot, 0)
                tstore(originSlot, 0)
            }

            if (!hookOk) {
                assembly {
                    revert(add(hookReturn, 32), mload(hookReturn))
                }
            }
        }

        // Dispatch LayerZero settlement notice back to source chain if options/fee provided
        if (_options.length > 0 || remainingValue > 0) {
            bytes memory settlementMsg = abi.encode(intentId, msg.sender);
            bytes memory lzOpts = _options.length > 0 ? _options : bytes("");
            MessagingFee memory fee = _quote(_intent.srcEid, settlementMsg, lzOpts, false);
            if (remainingValue < fee.nativeFee) {
                revert InsufficientPayment(fee.nativeFee, remainingValue);
            }
            uint256 refundAmount = remainingValue - fee.nativeFee;
            settlementGuid = _lzSend(
                _intent.srcEid,
                settlementMsg,
                lzOpts,
                MessagingFee(fee.nativeFee, 0),
                payable(msg.sender)
            ).guid;

            if (refundAmount > 0) {
                _sendOrQueueNative(msg.sender, refundAmount);
            }
        } else {
            settlementGuid = keccak256(abi.encodePacked(intentId, msg.sender, block.timestamp));
        }

        emit OutcomeIntentFulfilled(intentId, msg.sender, _intent.recipient, _intent.outputToken, received);
    }

    function reclaimExpiredIntentEscrow(bytes32 _intentId) external nonReentrant {
        EscrowRecord storage escrow = escrows[_intentId];
        if (!escrow.exists || escrow.settled) revert InvalidEscrowState(_intentId);
        if (block.timestamp <= escrow.deadline) revert EscrowNotExpired(escrow.deadline, block.timestamp);

        escrow.settled = true;
        uint256 amount = escrow.amount;
        if (escrow.token == address(0)) {
            totalEscrowedNative -= amount;
            _sendOrQueueNative(escrow.user, amount);
        } else {
            IERC20(escrow.token).safeTransfer(escrow.user, amount);
        }

        emit IntentEscrowSettled(_intentId, escrow.user, escrow.token, amount);
    }

    function _lzReceive(
        Origin calldata _origin,
        bytes32 _guid,
        bytes calldata _message,
        address,
        bytes calldata
    ) internal override nonReentrant {
        if (_message.length == 32 || _message.length == 64) {
            bytes32 intentId;
            address solver;
            if (_message.length == 32) {
                intentId = abi.decode(_message, (bytes32));
                solver = abi.decode(abi.encodePacked(bytes12(0), _origin.sender), (address));
            } else {
                (intentId, solver) = abi.decode(_message, (bytes32, address));
            }

            EscrowRecord storage escrow = escrows[intentId];
            if (escrow.exists && !escrow.settled && escrow.amount > 0) {
                escrow.settled = true;
                uint256 amount = escrow.amount;
                if (escrow.token == address(0)) {
                    totalEscrowedNative -= amount;
                    _sendOrQueueNative(solver, amount);
                } else {
                    IERC20(escrow.token).safeTransfer(solver, amount);
                }
                emit IntentEscrowSettled(intentId, solver, escrow.token, amount);
            }
            return;
        }

        (
            address originalSender,
            address refundRecipient,
            Instruction[] memory instructions
        ) = abi.decode(_message, (address, address, Instruction[]));

        uint32 srcEid = _origin.srcEid;
        uint256 remainingValue = _executeInstructionsMemory(originalSender, srcEid, instructions, msg.value);

        emit BatchExecuted(srcEid, _guid, originalSender, instructions.length);

        if (remainingValue > 0 && refundRecipient != address(0)) {
            _sendOrQueueNative(refundRecipient, remainingValue);
        }
    }

    function _executeInstructionsMemory(
        address _originalSender,
        uint32 _srcEid,
        Instruction[] memory _instructions,
        uint256 _providedValue
    ) internal returns (uint256 remainingValue) {
        bytes32 senderSlot = SENDER_SLOT;
        bytes32 originSlot = ORIGIN_SLOT;

        assembly {
            tstore(senderSlot, _originalSender)
            tstore(originSlot, _srcEid)
        }

        remainingValue = _providedValue;
        uint256 len = _instructions.length;
        address lzEndpoint = address(endpoint);

        for (uint256 i = 0; i < len; ) {
            Instruction memory inst = _instructions[i];

            if (inst.target == address(this) || inst.target == lzEndpoint || inst.target == address(0)) {
                assembly {
                    tstore(senderSlot, 0)
                    tstore(originSlot, 0)
                }
                revert RestrictedTarget(inst.target);
            }

            if (inst.value > 0) {
                if (remainingValue < inst.value) {
                    assembly {
                        tstore(senderSlot, 0)
                        tstore(originSlot, 0)
                    }
                    revert InsufficientMsgValue(inst.value, remainingValue);
                }
                unchecked {
                    remainingValue -= inst.value;
                }
            }

            (bool success, bytes memory returnData) = inst.target.call{value: inst.value}(inst.payload);

            if (!success) {
                assembly {
                    tstore(senderSlot, 0)
                    tstore(originSlot, 0)
                    revert(add(returnData, 32), mload(returnData))
                }
            }

            unchecked {
                ++i;
            }
        }

        assembly {
            tstore(senderSlot, 0)
            tstore(originSlot, 0)
        }
    }

    function _validateInstructionsAndSum(Instruction[] calldata _instructions)
        internal
        view
        returns (uint256 totalValue)
    {
        address lzEndpoint = address(endpoint);
        for (uint256 i = 0; i < _instructions.length; ) {
            address target = _instructions[i].target;
            if (target == address(this) || target == lzEndpoint || target == address(0)) {
                revert RestrictedTarget(target);
            }
            totalValue += _instructions[i].value;
            unchecked {
                ++i;
            }
        }
    }

    function _hashInstructions(Instruction[] calldata _instructions) internal pure returns (bytes32) {
        bytes32[] memory hashes = new bytes32[](_instructions.length);
        for (uint256 i = 0; i < _instructions.length; ) {
            hashes[i] = keccak256(
                abi.encode(
                    INSTRUCTION_TYPEHASH,
                    _instructions[i].target,
                    _instructions[i].value,
                    keccak256(_instructions[i].payload)
                )
            );
            unchecked {
                ++i;
            }
        }
        return keccak256(abi.encodePacked(hashes));
    }

    function _tokenBalance(address _token, address _account) internal view returns (uint256) {
        if (_token == address(0) || _token == NATIVE_ETH_SENTINEL) {
            return _account.balance;
        }
        return IERC20(_token).balanceOf(_account);
    }

    function _sendOrQueueNative(address _to, uint256 _amount) internal {
        if (_amount == 0) return;
        uint256 stipend = REFUND_GAS_STIPEND;
        bool ok;
        assembly {
            ok := call(stipend, _to, _amount, 0, 0, 0, 0)
        }
        if (!ok) {
            claimableNative[_to] += _amount;
            totalClaimableNative += _amount;
            emit NativeClaimQueued(_to, _amount);
        }
    }

    function claimNative() external nonReentrant {
        uint256 amount = claimableNative[msg.sender];
        if (amount == 0) revert TransferFailed();
        claimableNative[msg.sender] = 0;
        totalClaimableNative -= amount;

        (bool ok, ) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit NativeClaimed(msg.sender, amount);
    }

    function rescueStuckNative() external nonReentrant onlyOwner {
        uint256 reserved = totalEscrowedNative + totalClaimableNative;
        uint256 balance = address(this).balance;
        if (balance <= reserved) revert TransferFailed();

        uint256 rescuable = balance - reserved;
        (bool success, ) = owner().call{value: rescuable}("");
        if (!success) revert TransferFailed();
        emit StuckNativeRescued(owner(), rescuable);
    }


    function _resolveSrcEid() internal view returns (uint32) {
        (bool ok, bytes memory out) = address(endpoint).staticcall(abi.encodeWithSignature("eid()"));
        if (ok && out.length >= 32) return abi.decode(out, (uint32));
        return 0;
    }


    function _payNative(uint256 _nativeFee) internal view override returns (uint256) {
        if (msg.value < _nativeFee) revert NotEnoughNative(msg.value);
        return _nativeFee;
    }
    receive() external payable {}
}
