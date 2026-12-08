// Generated from actual solc ABI/AST by harness/megaeth/generate-publication-consent.ts.
export const danceVerdictsAbi = [
  {
    "type": "constructor",
    "inputs": [
      {
        "name": "deployment",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Deployment",
        "components": [
          {
            "name": "communityId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "directory",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "directoryRuntimeHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learningRecords",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "learningRecordsRuntimeHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "posts",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "postsRuntimeHash",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "verifier",
        "type": "address",
        "internalType": "contract DanceCapturePolicyV2"
      },
      {
        "name": "verifierHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "EXECUTION_RULE",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "NOT_PASSED",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "PASS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "REVIEW_WINDOW_MS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "VERSION",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "bindIdentity",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.BindIdentity",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "accountCommitment",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "wallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedIdentityEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "sourceGroupId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "sourceBindingGroupEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "sourceCurrentGroupEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "destinationGroupId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "destinationGroupEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "createSingleton",
            "type": "bool",
            "internalType": "bool"
          },
          {
            "name": "active",
            "type": "bool",
            "internalType": "bool"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "capturePolicy",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract DanceCapturePolicyV2"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "capturePolicyRuntimeHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "commandReceipts",
    "inputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "commandHash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "operation",
        "type": "uint8",
        "internalType": "enum DanceVerdictWireV2.Operation"
      },
      {
        "name": "resourceId",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "resourceEpoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "committedAtSeconds",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "commitVerdict",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "encoded",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "communityId",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "configureOwner",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.ConfigureOwner",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedController",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedPublisher",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedLearningRecords",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "ownerWallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "validFromSeconds",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expiresAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "deploymentBlock",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "directory",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract ICommunityDirectoryV1"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "directoryRuntimeHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "grantReviewer",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.GrantReviewer",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "reviewerWallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedReviewerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expiresAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "groups",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "memberCount",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "pendingRebinds",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "successor",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "active",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "identities",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "wallet",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "groupId",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "groupEpoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "active",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "invalidateRules",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.InvalidateRules",
        "components": [
          {
            "name": "expectedRulesEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "invalidateSubmission",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.InvalidateSubmission",
        "components": [
          {
            "name": "captureId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learnerWallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedMediaEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "reason",
            "type": "uint8",
            "internalType": "uint8"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "isAdmitted",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "learningRecords",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract ILearningRecordsV5"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "learningRecordsRuntimeHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "media",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "ready",
        "type": "bool",
        "internalType": "bool"
      },
      {
        "name": "invalidationReason",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "mergeGroups",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.MergeGroups",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "leftGroupId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "expectedLeftEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "rightGroupId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "expectedRightEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "newGroupId",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "ownerContext",
    "inputs": [],
    "outputs": [
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "controller",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "wallet",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "validFromSeconds",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "expiresAtSeconds",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "posts",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract ICommunityPostsV1"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "postsRuntimeHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "recordingUsed",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "references",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "revision",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "segmentLayoutSha256",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "active",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "registerSubmission",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "encoded",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "registrationOf",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "captureAbi",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "submissionAbi",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "submissionHash",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "reviewerRoles",
    "inputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "address"
      }
    ],
    "outputs": [
      {
        "name": "epoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "ownerEpoch",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "expiresAtSeconds",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "active",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "revokeReviewer",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.RevokeReviewer",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "reviewerWallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "expectedReviewerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "rulesEpoch",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "setReference",
    "inputs": [
      {
        "name": "id",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "hash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "p",
        "type": "tuple",
        "internalType": "struct DanceVerdictWireV2.SetReference",
        "components": [
          {
            "name": "expectedOwnerEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "expectedConfigurationRevision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "referenceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "expectedReferenceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "revision",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "segmentLayoutSha256",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "active",
            "type": "bool",
            "internalType": "bool"
          }
        ]
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceVerdictAuthorityV2.Receipt",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "operation",
            "type": "uint8",
            "internalType": "enum DanceVerdictWireV2.Operation"
          },
          {
            "name": "resourceId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "resourceEpoch",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "sourceHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "submissionId",
    "inputs": [
      {
        "name": "learner",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "captureId",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "verdicts",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "commandHash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "submissionHash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "reviewerAccountCommitment",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "reviewerWallet",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "committedAtSeconds",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "category",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "withinFrozenOfferWindow",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "event",
    "name": "CommandAppliedV2",
    "inputs": [
      {
        "name": "caller",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "commandId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "operation",
        "type": "uint8",
        "indexed": true,
        "internalType": "enum DanceVerdictWireV2.Operation"
      },
      {
        "name": "commandHash",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "resourceId",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "resourceEpoch",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "committedAtSeconds",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "SubmissionInvalidatedV2",
    "inputs": [
      {
        "name": "submissionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "commandId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "mediaEpoch",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "reason",
        "type": "uint8",
        "indexed": false,
        "internalType": "uint8"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "SubmissionRegisteredV2",
    "inputs": [
      {
        "name": "submissionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "commandId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "learner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "captureHash",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "submissionHash",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "trustedSubmittedAtMs",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "reviewDeadlineMs",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "VerdictCommittedV2",
    "inputs": [
      {
        "name": "submissionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "commandId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "learner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "learnerAccountCommitment",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "sourceHash",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "verdict",
        "type": "tuple",
        "indexed": false,
        "internalType": "struct DanceVerdictsV2.Verdict",
        "components": [
          {
            "name": "commandHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "submissionHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "reviewerAccountCommitment",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "reviewerWallet",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "committedAtSeconds",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "category",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "withinFrozenOfferWindow",
            "type": "bool",
            "internalType": "bool"
          }
        ]
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "error",
    "name": "CommandConflict",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidCommand",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidGroup",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidIdentity",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidReference",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidRules",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidSource",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidSubmission",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidVerdict",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidWindow",
    "inputs": []
  },
  {
    "type": "error",
    "name": "MediaUnavailable",
    "inputs": []
  },
  {
    "type": "error",
    "name": "RecordingAlreadyUsed",
    "inputs": []
  },
  {
    "type": "error",
    "name": "StaleContext",
    "inputs": []
  },
  {
    "type": "error",
    "name": "Unauthorized",
    "inputs": []
  },
  {
    "type": "error",
    "name": "VerdictAlreadyCommitted",
    "inputs": []
  }
] as const;
export const danceVerdictsBuild = {
  "schema": "pirate.publication-build/1",
  "contract": "DanceVerdictsV2",
  "compiler": "0.8.30+commit.73712a01",
  "evmVersion": "cancun",
  "optimizerRuns": 1,
  "viaIR": true,
  "abiSha256": "0x59c5251a570174231482b23cfaab8170d48fe785bf609b4c10c735f3446a9beb",
  "runtimeTemplateHash": "0x71b5db0d6f9fc2d85e3cda532ec0ea927d5348f977272997634d4bd1e25d9f80",
  "runtimeBytes": 23942,
  "immutableReferences": {
    "12913": [
      {
        "start": 1517,
        "length": 32
      },
      {
        "start": 14791,
        "length": 32
      },
      {
        "start": 20216,
        "length": 32
      },
      {
        "start": 21406,
        "length": 32
      },
      {
        "start": 21676,
        "length": 32
      }
    ],
    "12916": [
      {
        "start": 964,
        "length": 32
      },
      {
        "start": 13838,
        "length": 32
      },
      {
        "start": 20145,
        "length": 32
      },
      {
        "start": 21619,
        "length": 32
      }
    ],
    "12918": [
      {
        "start": 2259,
        "length": 32
      },
      {
        "start": 13874,
        "length": 32
      },
      {
        "start": 20112,
        "length": 32
      },
      {
        "start": 21586,
        "length": 32
      }
    ],
    "12921": [
      {
        "start": 2622,
        "length": 32
      },
      {
        "start": 13916,
        "length": 32
      },
      {
        "start": 18787,
        "length": 32
      },
      {
        "start": 20356,
        "length": 32
      },
      {
        "start": 20994,
        "length": 32
      },
      {
        "start": 21268,
        "length": 32
      },
      {
        "start": 22150,
        "length": 32
      },
      {
        "start": 22290,
        "length": 32
      },
      {
        "start": 22450,
        "length": 32
      },
      {
        "start": 22593,
        "length": 32
      },
      {
        "start": 22828,
        "length": 32
      },
      {
        "start": 22886,
        "length": 32
      }
    ],
    "12923": [
      {
        "start": 1575,
        "length": 32
      },
      {
        "start": 13952,
        "length": 32
      },
      {
        "start": 21235,
        "length": 32
      },
      {
        "start": 22795,
        "length": 32
      }
    ],
    "12926": [
      {
        "start": 1679,
        "length": 32
      },
      {
        "start": 13994,
        "length": 32
      },
      {
        "start": 20484,
        "length": 32
      },
      {
        "start": 21178,
        "length": 32
      },
      {
        "start": 21993,
        "length": 32
      },
      {
        "start": 22736,
        "length": 32
      }
    ],
    "12928": [
      {
        "start": 1779,
        "length": 32
      },
      {
        "start": 14030,
        "length": 32
      },
      {
        "start": 21145,
        "length": 32
      },
      {
        "start": 22703,
        "length": 32
      }
    ],
    "12935": [
      {
        "start": 1336,
        "length": 32
      },
      {
        "start": 14088,
        "length": 32
      }
    ],
    "17575": [
      {
        "start": 1924,
        "length": 32
      },
      {
        "start": 2794,
        "length": 32
      },
      {
        "start": 19507,
        "length": 32
      },
      {
        "start": 21917,
        "length": 32
      }
    ],
    "17577": [
      {
        "start": 666,
        "length": 32
      },
      {
        "start": 1891,
        "length": 32
      },
      {
        "start": 19552,
        "length": 32
      },
      {
        "start": 21884,
        "length": 32
      }
    ]
  },
  "sources": {
    "contracts/dance/DanceCapturePolicyV2.sol": {
      "keccak256": "0x2ca953b6423ace738a9236c7e3e0b9dc3bed4a2636cf1409ebb88ab87e802473",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://a865663b6280472fdb90467a29a19e9b30bd875554f6082bef234383b250c73d",
        "dweb:/ipfs/QmRFMZdf7j7GDMepHihCZvjofzg3DP9THy3R7zFatVU15A"
      ]
    },
    "contracts/dance/DanceVerdictAuthorityV2.sol": {
      "keccak256": "0x6916bacb973d59e0e5bb201daece513cffda490bf549459d31b3fe455d8112ae",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://05e39b434298855090da19518bcbc72853ba9bce7a935d0abcdbb39ca24f4275",
        "dweb:/ipfs/QmSXquwppbh2cZYfA7C3rDYrJA2MQ86hfPYsUKmRYouKFj"
      ]
    },
    "contracts/dance/DanceVerdictWireV2.sol": {
      "keccak256": "0x6abb8c5cc8f15983ac4e1d93dc1e4e5b10cd0be18e85ebcbf338938fe471eec2",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://89afbd84d79da430234e2ca6581f5d389a4d6b234d3d87e93249bc2b2f732a10",
        "dweb:/ipfs/QmNzjoFHUs9gYmTWkNtgnbbquxFfcKNp7jyws3TWK3dejQ"
      ]
    },
    "contracts/dance/DanceVerdictsV2.sol": {
      "keccak256": "0x8a0ff2df79653b7e60a1ddabee8f72fccf7e6a2e5f5be54594b55d38fdd577f1",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://e6d29082c465b35989ab44901de7fa0920a2a31654e1aeb6a88634dd46bb86a2",
        "dweb:/ipfs/Qmf7uJsortLVgtmKCPeyzEtmcsL4kfWhHxj1wbu9xMeWz7"
      ]
    },
    "contracts/interfaces/community/ICommunityDirectoryV1.sol": {
      "keccak256": "0xb620d0288bf64dc50aeb08445c9ded516e824730cfb902355c2028a843afe897",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://71ebc28636aef8ec5d18ad4dbfde18cc7f6f809e0bcb3fae201e274ef7394203",
        "dweb:/ipfs/QmNf3LWJy6YeSBgegWQUjjDbTGgsr8LkJWLE4PdNMTd14C"
      ]
    },
    "contracts/interfaces/community/ICommunityPostsV1.sol": {
      "keccak256": "0x4049e71f8d0ba83114549fb653b0bf2b94a183ba32fdf8a659328259ed568ba0",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://ca8cfdb02904ecb405c7c8403876a381ea41a48f5e2b5c4564a466c915a1a365",
        "dweb:/ipfs/Qmc6CJu6377tGnZZTcVCEXicci6ZB6bPTE7uqF9FNHKMo1"
      ]
    }
  }
} as const;
export const danceVerdictsRuntimeTemplate = "0x6080806040526004361015610012575f80fd5b5f3560e01c9081630c8a447e14610ad8575080631456926b14610a6d5780631519551814610a2957806315a21b8714610a0f57806318d93730146109e157806325e7d78a146109c457806327b56531146109aa5780632e89afaf1461093f57806330c5ed8f146109255780633a58b2ee146108f6578063448a975d146108bc57806346ed60171461083f5780634b13fefc146108185780634bd8588b146107b857806356299fd61461073057806356f9afcd146107165780635a833829146106dc57806364591896146106be57806367b2cf1d1461067a5780636a4384bf1461064a5780636d93b04e146101c9578063774e6eb4146106105780637f50861a146105d657806381638e9b1461056757806382100e3f146105235780639b7122cc146104f4578063a363a267146104d2578063a97eeed614610449578063bcc0fd861461041b578063c28e1de8146103f3578063c41c2f24146103af578063c4ffc82e14610392578063cc877cc714610323578063cfbbbd9e14610308578063e0ab023f146102bd578063e79b718214610283578063ef161bcb14610212578063ff3ab78f146101ce5763ffa1ad74146101c9575f80fd5b610c4a565b3461020e5761014036600319011261020e5761010036604319011261020e5761020a6101fe602435600435614448565b60405191829182610b82565b0390f35b5f80fd5b3461020e57602036600319011261020e576004355f52600760205260a060405f2080549060ff6002600183015492015416906040519260018060401b038116845260018060401b038160401c16602085015260018060401b039060801c166040840152606083015215156080820152f35b3461020e575f36600319011261020e5760206040517f00000000000000000000000000000000000000000000000000000000000000008152f35b3461020e57602036600319011261020e576004355f52600b602052606060405f205460ff6040519160018060401b0381168352818160401c161515602084015260481c166040820152f35b3461020e575f36600319011261020e57602060405160018152f35b3461020e57602036600319011261020e576001600160a01b03610344610c65565b165f526005602052608060405f205460ff6040519160018060401b038116835260018060401b038160401c16602084015260018060401b0381851c16604084015260c01c1615156060820152f35b3461020e5761020a6101fe6103a636610bce565b92919091613b2d565b3461020e575f36600319011261020e576040517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b3461020e575f36600319011261020e576004546040516001600160401b039091168152602090f35b3461020e5760a036600319011261020e57606036604319011261020e5761020a6101fe6024356004356137d4565b3461020e57604036600319011261020e576001600160a01b0361046a610c65565b165f52600960205260405f206024355f5260205260a060405f2080549060ff600182015416906104ae60036002830154920154926040519485526020850190610b61565b6040838101919091526001600160401b03828116606085015291901c166080820152f35b3461020e575f36600319011261020e5760206104ec613597565b604051908152f35b3461020e57604036600319011261020e5760206104ec610512610c65565b6024359061051e61536e565b6159ce565b3461020e575f36600319011261020e576040517f00000000000000000000000000000000000000000000000000000000000000006001600160401b03168152602090f35b3461020e57602036600319011261020e576004355f52600660205260a060405f2060ff815491600260018201549101549060405193600180871b038116855260018060401b0390861c166020850152604084015260018060401b038116606084015260401c1615156080820152f35b3461020e575f36600319011261020e5760206040517f00000000000000000000000000000000000000000000000000000000000000008152f35b3461020e575f36600319011261020e5760206040517f00000000000000000000000000000000000000000000000000000000000000008152f35b3461020e576101c036600319011261020e5761018036604319011261020e5761020a6101fe602435600435612f04565b3461020e575f36600319011261020e576040517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b3461020e575f36600319011261020e57602060405163240c84008152f35b3461020e575f36600319011261020e5760206040517f00000000000000000000000000000000000000000000000000000000000000008152f35b3461020e5761020a6101fe61072a36610b3d565b91612a5d565b3461020e575f36600319011261020e57610748614e8e565b8061075b575b6020906040519015158152f35b5060206107b17f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b905061074e565b3461020e57602036600319011261020e576004355f526008602052608060405f2080549060ff6002600183015492015416906040519260018060401b038116845260018060401b039060401c166020840152604083015215156060820152f35b3461020e575f36600319011261020e5760206040515f516020615cd15f395f51905f528152f35b3461020e57602036600319011261020e576004355f52600c60205260e060405f2060ff81549160018101549060036002820154910154916040519485526020850152604084015260018060a01b038116606084015260018060401b038160a01c1660808401528181851c1660a084015260e81c16151560c0820152f35b3461020e575f36600319011261020e5760206040517f00000000000000000000000000000000000000000000000000000000000000008152f35b3461020e57602036600319011261020e576004355f52600d602052602060ff60405f2054166040519015158152f35b3461020e5761020a6101fe61093936610c25565b91612559565b3461020e575f36600319011261020e575f54600154600254600354604080516001600160401b03808716825295821c861660208201526001600160a01b0394851691810191909152928216606084015260a091821c841660808401529092169181019190915260c090f35b3461020e5761020a6101fe6109be36610c25565b91612076565b3461020e5761020a6101fe6109d836610bce565b92919091611839565b3461020e5760e036600319011261020e5760a036604319011261020e5761020a6101fe6024356004356113a7565b3461020e5761020a6101fe610a2336610b3d565b91610f25565b3461020e575f36600319011261020e576040517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b3461020e57602036600319011261020e576004355f52600a602052610ac060405f206002810154610ace610aac6001610aa585610da1565b9401610da1565b604051948594606086526060860190610b19565b908482036020860152610b19565b9060408301520390f35b3461020e575f36600319011261020e577f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03168152602090f35b805180835260209291819084018484015e5f828201840152601f01601f1916010190565b60c060031982011261020e5760043591608060243592604319011261020e57604490565b90600b821015610b6e5752565b634e487b7160e01b5f52602160045260245ffd5b919091608060a082019380518352610ba260208201516020850190610b61565b604081810151908401526060808201516001600160401b03908116918501919091529082015116910152565b90606060031983011261020e5760043591602435916044356001600160401b03811161020e578260238201121561020e576004810135926001600160401b03841161020e576024848301011161020e576024019190565b61012060031982011261020e576004359160e060243592604319011261020e57604490565b3461020e575f36600319011261020e57602060405160028152f35b600435906001600160a01b038216820361020e57565b35906001600160a01b038216820361020e57565b90600182811c92168015610cbd575b6020831014610ca957565b634e487b7160e01b5f52602260045260245ffd5b91607f1691610c9e565b60a081019081106001600160401b03821117610ce257604052565b634e487b7160e01b5f52604160045260245ffd5b608081019081106001600160401b03821117610ce257604052565b60e081019081106001600160401b03821117610ce257604052565b606081019081106001600160401b03821117610ce257604052565b60c081019081106001600160401b03821117610ce257604052565b61010081019081106001600160401b03821117610ce257604052565b601f909101601f19168101906001600160401b03821190821017610ce257604052565b9060405191825f825492610db484610c8f565b8084529360018116908115610e1f5750600114610ddb575b50610dd992500383610d7e565b565b90505f9291925260205f20905f915b818310610e03575050906020610dd9928201015f610dcc565b6020919350806001915483858901015201910190918492610dea565b905060209250610dd994915060ff191682840152151560051b8201015f610dcc565b60405190610e4e82610cc7565b5f6080838281528260208201528260408201528260608201520152565b35906001600160401b038216820361020e57565b356001600160401b038116810361020e5790565b356001600160a01b038116810361020e5790565b6001600160401b0390811660010191908211610ebf57565b634e487b7160e01b5f52601160045260245ffd5b8054600160401b600160801b03191660409290921b600160401b600160801b0316919091179055565b8054600160801b600160c01b03191660809290921b600160801b600160c01b0316919091179055565b610f2d610e41565b506040519260208401906001600160401b03610f4882610e6b565b16825260208101906001600160401b03610f6183610e6b565b166040878101919091528101926001600160a01b03610f7f85610c7b565b166060888101919091528201966001600160401b03610f9d89610e6b565b16608082015260808152610fb260a082610d7e565b610fba610e41565b50611058610fc661536e565b926020845191604060018060a01b03838801511696015160405196838801945f516020615d115f395f51905f528652604089015260608801526080870152600360a08701523360c08701528960e087015260e0865261102761010087610d7e565b60405194859383850197518091895e840190838201905f8252519283915e01015f815203601f198101835282610d7e565b5190208415801561139d575b61138e57335f52600960205260405f20855f5260205260405f206040519161108b83610cc7565b81548352600360ff600184015416926110a8602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081611382575b506113735751600b811015610b6e5761136957509061110f61110961111593610e7f565b91610e7f565b90614a3e565b9360018060a01b036060860151163314801590611350575b611342576001600160a01b0361114283610e93565b165f908152600560205260409020546001600160401b039081169061116683610e7f565b16036113335761117861117d91610e7f565b610ea7565b93516040516001600160401b039091169461119782610cf6565b6001600160401b0316808252602082019586525f60408301818152606084019182529196909161121991611209906001600160a01b036111d688610e93565b165f908152600560205260409020955186546001600160401b0319166001600160401b0391821617875590511685610ed3565b516001600160401b031683610efc565b51815460ff60c01b191690151560c01b60ff60c01b161790556001600160a01b039061124490610e93565b169161124e610e41565b50611257614ba7565b6040519461126486610cc7565b82865260208601946003865260408701958187526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff90921660ff199290921691909117909255965160028201559251600393840180546001600160401b0319166001600160401b0392831617815596519396931692611308908490610ed3565b6040519384526020840152604083015260608201525f516020615d315f395f51905f5260803392a490565b63cf70683d60e01b5f5260045ffd5b6282b42960e81b5f5260045ffd5b506001600160a01b0361136283610e93565b161561112d565b9550505050505090565b636f1ff6b760e01b5f5260045ffd5b9050825114155f6110e5565b6312f269e560e01b5f5260045ffd5b5080861415611064565b906113b0610e41565b506040519160208301916044356001600160401b03811680820361020e578452606435906001600160401b03821680830361020e5760408701526084359160018060a01b0383169586841415928361020e576060890188905260a435926001600160401b0384169182850361020e578260808c015260c4359360018060401b0385169b8c860361020e578c60a082015260a0815261144f60c082610d7e565b611457610e41565b506114c48b602061146661536e565b94855192604060018060a01b03848901511697015160405197848901955f516020615d115f395f51905f52875260408a015260608901526080880152600260a08801523360c088015260e087015260e0865261102761010087610d7e565b51902089158015611779575b61138e57335f52600960205260405f208a5f5260205260405f20604051916114f783610cc7565b81548352600360ff60018401541692611514602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e571515908161176d575b506113735751600b811015610b6e5761175e57509061156f91614a3e565b9360018060a01b036060860151163314801590611754575b6113425761020e575f888152600560205260409020546001600160401b031603611333575f916001600160401b036115bd614ba7565b16891180159061173b575b61172c576115d590610ea7565b92516001600160401b03169161020e575061164c604051926115f684610cf6565b6001600160401b03908116808552602080860194855260408681019b8c526001606088019081525f8c815260059093529120955186546001600160401b0319169084161786559351909991611209911685610ed3565b51815460ff60c01b191690151560c01b60ff60c01b161790555061166e610e41565b50611677614ba7565b6040519461168486610cc7565b82865260208601946002865260408701958187526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff191660ff929092169190911790925596516002808301919091559351600390910180546001600160401b039283166001600160401b031990911617815596519396931692611308908490610ed3565b63392334ed60e01b5f5260045ffd5b5060a08401515f93506001600160401b031689116115c8565b50505f8815611587565b9a505050505050505050505090565b9050825114155f611551565b50808914156114d0565b6001600160401b038111610ce257601f01601f191660200190565b9291926117aa82611783565b916117b86040519384610d7e565b82948184528183011161020e578281602093845f960137010152565b51906001600160a01b038216820361020e57565b51906001600160401b038216820361020e57565b908060209392818452848401375f828201840152601f01601f1916010190565b805460ff60401b191691151560401b60ff60401b16919091179055565b909291611844610e41565b506104009061054090610560850361138e5761186136868361179e565b611869610e41565b5061187261536e565b9061190b8251604060018060a01b036020860151169401516040519460208601925f516020615d115f395f51905f528452604087015260608601526080850152600760a08501523360c08501528760e085015260e084526118d561010085610d7e565b60208060405194859382850197518091895e8401908282015f8152815193849201905e01015f815203601f198101835282610d7e565b5190208415801561205f575b61138e57335f52600960205260405f20855f5260205260405f206040519161193e83610cc7565b81548352600360ff6001840154169261195b602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081612053575b506113735751600b811015610b6e576113695750608081868101031261020e576119c181610e6b565b926119ce60208301610e6b565b936119fa6119de60408501610e6b565b6119f4876119ee60608801610e6b565b94614bd0565b50614c05565b6001600160401b0316611fa5576001600160a01b03611a17614c31565b169060e0604051809363530d1971831b8252602060048301528180611a40602482018d8a6117fc565b03915afa918215612048575f92611fb4575b50602082015196875f52600b60205260018060401b0360405f205416611fa5576080830180515f52600d60205260ff60405f205416611f9657515f52600d60205260405f20600160ff1982541617905580821161020e5784821161020e57841161020e578201926103ff1901606082015193611b0960018060401b0360a0850151169160018060401b0360c08601511693611b0060405197611af389610cc7565b610380608036920161179e565b8752369161179e565b9460208501958652604085015260608401526080830152855f52600a60205260405f2092825180519060018060401b038211610ce2578190611b4b8754610c8f565b601f8111611f46575b50602090601f8311600114611ee3575f92611ed8575b50508160011b915f199060031b1c19161784555b518051939092906001600160401b038511610ce25786948894611ba46001840154610c8f565b601f8111611e78575b50602090601f8311600114611df0575f516020615cb15f395f51905f52959383611c2c9460a097946003945f92611de5575b50505f1982851b1c1916600191821b17908201555b604083015160028201556060830151910180546001600160401b0319166001600160401b039283161781556080909201511690610ed3565b604051611c3881610d2c565b600180825260208083019182525f6040808501828152898352600b9093529020925183546001600160401b0319166001600160401b03919091161783559051611c839015158361181c565b51815460ff60481b191660489190911b60ff60481b1617905580516040808301516060808501518587015160c090960151845193845260208401919091526001600160401b0395861693830193909352918416918101919091529190961660808201525f196001831b019590951694a4611cfb610e41565b50611d04614ba7565b9260405193611d1285610cc7565b8185526020850193600785526040860194818652606087019260018452608088019060018060401b03168152335f52600960205260405f20865f5260205260405f208851815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255955160028201559151600390920180546001600160401b039384166001600160401b03199091161781559451600795921691611db8908390610ed3565b60405192835260208301526001604083015260608201525f516020615d315f395f51905f5260803392a490565b015190505f80611bdf565b90600184015f52805f20915f5b601f1985168110611e5a57509360018460a097946003945f516020615cb15f395f51905f529a98611c2c98601f19811610611e43575b505050811b016001820155611bf4565b01515f1983871b60f8161c191690555f8080611e33565b8282015184558b99508c985060019093019260209283019201611dfd565b9193955091939550600184015f5260205f20601f840160051c81019160208510611ece575b918997959391601f8c9896940160051c01905b818110611ebd5750611bad565b5f81558a98508b9750600101611eb0565b9091508190611e9d565b015190505f80611b6a565b5f8881528281209350601f198516905b818110611f2e5750908460019594939210611f16575b505050811b018455611b7e565b01515f1960f88460031b161c191690555f8080611f09565b92936020600181928786015181550195019301611ef3565b909150865f5260205f20601f840160051c81019160208510611f8c575b90601f859493920160051c01905b818110611f7e5750611b54565b5f8155849350600101611f71565b9091508190611f63565b63c02958bd60e01b5f5260045ffd5b630f0702a760e21b5f5260045ffd5b90915060e0813d60e011612040575b81611fd060e09383610d7e565b8101031261020e5761203460c060405192611fea84610d11565b611ff3816117d4565b84526020810151602085015260408101516040850152606081015160608501526080810151608085015261202960a082016117e8565b60a0850152016117e8565b60c0820152905f611a52565b3d9150611fc3565b6040513d5f823e3d90fd5b9050825114155f611998565b5080871415611917565b35801515810361020e5790565b919091612081610e41565b5060405192602084016001600160401b0361209b85610e6b565b16815260208401936001600160401b036120b486610e6b565b166040870152604081013594856060880152606082019060018060401b036120db83610e6b565b166080898101919091528301926001600160401b036120f985610e6b565b1660a08a015260a0810135948560c08b015260c08201998a35801515810361020e57151560e082015260e0815261213261010082610d7e565b61213a610e41565b506121a761214661536e565b926020845191604060018060a01b03838801511696015160405196838801945f516020615d115f395f51905f528652604089015260608801526080870152600660a08701523360c08701528c60e087015260e0865261102761010087610d7e565b51902087158015612537575b61138e57335f52600960205260405f20885f5260205260405f20604051916121da83610cc7565b81548352600360ff600184015416926121f7602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e571515908161252b575b506113735751600b811015610b6e5761251e57509061225861110961225e93610e7f565b90614bd0565b50855f52600860205260405f206040519161227883610cf6565b81546001600160401b03808216808652604092831c90911660208601908152600185015492860192835260029094015460ff161515606086019081529193928a1591908215612515575b82156124fa575b82156124db575b505061249a576122df8a612069565b156124b557506122ee84610e7f565b81516001600160401b03908116911611155b61249a5761230d84610e7f565b90516001600160401b0391821691161490816124a9575b5061249a57516123d792600291612357906123519061234b906001600160401b0316610ea7565b94610e7f565b98612069565b906123bb6040519461236886610cf6565b6001600160401b039081168087529a811660208088019182526040888101958652951515606089019081525f8d81526008909252959020965187546001600160401b031916908316178755511685610ed3565b51600184015551151591019060ff801983541691151516179055565b6123df610e41565b506123e8614ba7565b604051946123f586610cc7565b82865260208601946006865260408701958187526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255965160028201559251600390930180546001600160401b039485166001600160401b03199091161781559551600696931692611308908490610ed3565b632fa0ffc960e11b5f5260045ffd5b9050518314155f612324565b51158061230057506124c684610e7f565b81516001600160401b03908116911610612300565b9091506001600160401b03906124f090610e7f565b1614155f806122d0565b91506001600160401b0361250d88610e7f565b1615916122c9565b881592506122c2565b9850505050505050505090565b9050825114155f612234565b50808714156121b3565b6001600160401b03908116908114610ebf5760010190565b919091612564610e41565b506040519160208301906001600160401b0361257f82610e6b565b168252602081016001600160401b0361259782610e6b565b166040860152604082013592836060870152606083019160018060401b036125be84610e6b565b1660808801526080840135938460a089015260a081019260018060401b036125e585610e6b565b1660c08a015260c0820135988960e082015260e0815261260761010082610d7e565b61260f610e41565b5061267c61261b61536e565b926020845191604060018060a01b03838801511696015160405196838801945f516020615d115f395f51905f528652604089015260608801526080870152600560a08701523360c08701528c60e087015260e0865261102761010087610d7e565b51902087158015612a37575b61138e57335f52600960205260405f20885f5260205260405f20604051916126af83610cc7565b81548352600360ff600184015416926126cc602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081612a2b575b506113735751600b811015610b6e5761251e57509061225861110961272d93610e7f565b505f84815260076020526040808220858352912094909314918215612a1b575b8215612a0b575b82156129e6575b5081156129c4575b5080156129ae575b8015612998575b8015612990575b8015612971575b6129625780548254604082811c6001600160401b039081169290911c8116919091019291908311610ebf5760028201805460ff1916905561289d938692600192849184916001600160401b03906127d8908216612541565b16828060401b031982541617815501556002810160ff198154169055818060401b0361280b838060401b03835416612541565b16828060401b0319825416178155015560026040519161282a83610cc7565b60018084525f60208086018281526001600160401b0394851660408089019182526060890185815260808a019687528c86526007909452909320965187546001600160401b03191690861617875551929390926123bb929161288d911687610ed3565b516001600160401b031685610efc565b6128a5610e41565b506128ae614ba7565b92604051936128bc85610cc7565b8185526020850193600585526040860194818652606087019260018452608088019060018060401b03168152335f52600960205260405f20865f5260205260405f208851815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255955160028201559151600390920180546001600160401b039384166001600160401b03199091161781559451600595921691611db8908390610ed3565b63036c503960e61b5f5260045ffd5b505f848152600760205260409020546001600160401b03161515612780565b508315612779565b50815460801c6001600160401b03161515612772565b50805460801c6001600160401b0316151561276b565b83546001600160401b039081169250906129dd90610e7f565b1614155f612763565b83549192506001600160401b039182169190612a0190610e7f565b161415905f61275b565b600285015460ff16159250612754565b600284015460ff1615925061274d565b9050825114155f612709565b50808a1415612688565b359060ff8216820361020e57565b3560ff8116810361020e5790565b919091612a68610e41565b50612a7161536e565b60405183356020808301828152929693908601926001600160a01b03612a9685610c7b565b1660408901526060604088019760018060401b03612ab38a610e6b565b16828b0152019760ff612ac58a612a41565b16608082015260808152612ada60a082610d7e565b612ae2610e41565b50612b4f612aee61536e565b926020845191604060018060a01b03838801511696015160405196838801945f516020615d115f395f51905f528652604089015260608801526080870152600960a08701523360c08701528a60e087015260e0865261102761010087610d7e565b51902085158015612ed1575b61138e57335f52600960205260405f20865f5260205260405f2060405191612b8283610cc7565b81548352600360ff60018401541692612b9f602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081612ec5575b506113735751600b811015610b6e57612eba5750612bf8615435565b6001600160a01b03612c0985610e93565b16158015612eb2575b8015612e9f575b8015612e8a575b612e7b576001600160a01b03612c3585610e93565b163314159081612e5f575b5061134257612c51612c5793610e93565b906159ce565b92835f52600b60205260405f209060405191612c7283610d2c565b546001600160401b03808216808552604083811c60ff908116158015602089015260489590951c169086015292612ca890610e7f565b16821491821592612e45575b5050611fa557837f639e534d96c349e9c281204df59142831b987fff11e78b21917541a942599ff26040612d73612cf48795600180851b03905116610ea7565b98612cfe81612a4f565b99835190612d0b82610d2c565b5f196001861b019081168083525f602080850182815260ff909f168589019081528a8352600b909152908790209351845484191693169290921783559b51612d559015158361181c565b51815460ff60481b191660489190911b60ff60481b16179055612a4f565b60ff8251918a8352166020820152a3612d8a610e41565b50612d93614ba7565b60405194612da086610cc7565b82865260208601946009865260408701958187526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255965160028201559251600390930180546001600160401b039485166001600160401b03199091161781559551600996931692611308908490610ed3565b1515915081612e57575b505f80612cb4565b90505f612e4f565b60600151602001516001600160a01b031633141590505f612c40565b633e55b3b960e21b5f5260045ffd5b50600560ff612e988a612a4f565b1611612c20565b5060ff612eab89612a4f565b1615612c19565b508215612c12565b965050505050505090565b9050825114155f612bdc565b5080851415612b5b565b8054600160a01b600160e01b03191660a09290921b600160a01b600160e01b0316919091179055565b612f0c610e41565b5060405160443591906001600160401b03831680840361020e5760208201526064356001600160401b03811680820361020e576040830152608435606083015260a4356001600160a01b038116811415949092908561020e576001600160a01b038416608083015260c435926001600160401b038416840361020e576001600160401b0384811660a085015260e43560c085015261010435908116810361020e576001600160401b0381811660e08601526101243591908216820361020e576001600160401b03828116610100870152610144356101208701526101643593908416840361020e576001600160401b0384166101408701526101843594851515860361020e578515156101608801526101a43596871515880361020e5787151561018082015261018081526130436101a082610d7e565b61304b610e41565b5061305461536e565b906130b78251604060018060a01b036020860151169401516040519460208601925f516020615d115f395f51905f528452604087015260608601526080850152600460a08501523360c08501528d60e085015260e084526118d561010085610d7e565b5190208a15801561358d575b61138e57335f52600960205260405f208b5f5260205260405f20604051916130ea83610cc7565b81548352600360ff60018401541692613107602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081613581575b506113735751600b811015610b6e5761357157509061316291614bd0565b506084355f52600660205260405f20956084351590811561355c575b8115613540575b5061342f578554839060a01c6001600160401b03166135245750831593613518575b8315613505575b5082156134f2575b5081156134df575b508015613461575b801561343e575b61342f576132796001926132676040516131e681610cc7565b85815260208082018781525f604080850182815260608601838152608087018c8152610144358552600790965291909220945185546001600160401b0319166001600160401b03918216178655925160029493919261324c92909161288d911687610ed3565b518884015551151591019060ff801983541691151516179055565b5460a01c6001600160401b0316610ea7565b9461020e5760405161333b936002919061329282610cc7565b6001600160a01b0390811682526001600160401b039788166020808401828152610144356040808701918252988c1660608701908152971515608087019081526084355f908152600690945298909220945185546001600160a01b03191694169390931784559151909894959461330a911683612edb565b5160018201559251920180546001600160401b0319166001600160401b03939093169290921782555115159061181c565b613343610e41565b5061334c614ba7565b926040519361335a85610cc7565b818552602085019360048552604086019460843586526060870192828452608088019060018060401b03168152335f52600960205260405f20865f5260205260405f208851815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255955160028201559151600390920180546001600160401b039384166001600160401b03199091161781559451600495921691613401908390610ed3565b6040519283526084356020840152604083015260608201525f516020615d315f395f51905f5260803392a490565b63178423dd60e01b5f5260045ffd5b50610144355f908152600760205260409020546001600160401b031615156131cd565b5061346a61536e565b805190604060018060a01b036020830151169101516040519160208301937f5ae99d9a9108cd2930897d84e0c83a13c2d0bd002de4ac4101c831a779f2fdd3855260408401526060830152608082015260843560a082015260a081526134d160c082610d7e565b5190206101443514156131c6565b6001600160401b0316151590505f6131be565b6001600160401b0316151591505f6131b6565b6001600160401b0316151592505f6131ae565b60e435151593506131a7565b95613279945080935061353b925060449150615a56565b613267565b875460a01c6001600160401b039081169116141590505f613185565b5f9a506001600160a01b03891615915061317e565b9b50505050505050505050505090565b9050825114155f613144565b50808d14156130c3565b61359f615435565b506040516101208101906001600160401b03821181831017610ce2577ff938fcfd72fb3fc0b194a610f74663cdd453bf40db784b06b11125cd50802db7916040526020810160408201606083016080840160a085019060c086019260e087019461010088019660018060a01b037f00000000000000000000000000000000000000000000000000000000000000001689527f0000000000000000000000000000000000000000000000000000000000000000815260018060a01b037f00000000000000000000000000000000000000000000000000000000000000001682527f0000000000000000000000000000000000000000000000000000000000000000835260018060a01b037f00000000000000000000000000000000000000000000000000000000000000001684527f000000000000000000000000000000000000000000000000000000000000000085525f516020615cd15f395f51905f52865260018060401b037f0000000000000000000000000000000000000000000000000000000000000000168752303f885261373661536e565b805160208083015160409384015184519283019e8f52938201929092526001600160a01b039182166060820152608081019290925299518a1660a0820152905160c08201529051881660e0820152905161010082015290519095166101208601525161014085015251610160840152516001600160401b0316610180830152516101a08083019190915281526137ce6101c082610d7e565b51902090565b6137dc610e41565b506040516044356001600160401b038116916020810183830361020e57838152606435916001600160401b0383169182841415918261020e5760408101849052608435916001600160401b0383169182840361020e5782606082015260608152613847608082610d7e565b61384f610e41565b506138bc61385b61536e565b926020845191604060018060a01b03838801511696015160405196838801945f516020615d115f395f51905f528652604089015260608801526080870152600a60a08701523360c08701528d60e087015260e0865261102761010087610d7e565b51902088158015613b23575b61138e57335f52600960205260405f20895f5260205260405f20604051916138ef83610cc7565b81548352600360ff6001840154169261390c602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e5715159081613b17575b506113735751600b811015610b6e5761251e5750613965615435565b9060018060401b0360408301511603611333576060015151336001600160a01b0390911603613ae8575061020e578015159182613acf575b5050611333575b5015801590613abb575b613aac57600480546001600160401b03191660011790557f0000000000000000000000000000000000000000000000000000000000000000906139ef610e41565b506139f8614ba7565b9260405193613a0685610cc7565b8185526020850193600a85526040860194818652606087019260018452608088019060018060401b03168152335f52600960205260405f20865f5260205260405f208851815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255955160028201559151600390920180546001600160401b039384166001600160401b03199091161781559451600a95921691611db8908390610ed3565b6319557f1960e31b5f5260045ffd5b506004546001600160401b031615156139ae565b505f80546001600160401b03169091141591508061399d565b6001600160a01b039360609350613aff9250614a3e565b0151163303156139a4576282b42960e81b5f5260045ffd5b9050825114155f613949565b50808a14156138c8565b909291613b38610e41565b506101a0830361138e576101a081848101031261020e57604051602081016001600160401b03811182821017610ce2576040819052916101a083016001600160401b03811184821017610ce25760405280358352613b9860208201612a41565b916020840192835286604085019260408101358452613bb960608201610c7b565b9360608701948552613bcd60808301610e6b565b608088015260a082013560a0880152613be860c08301610e6b565b60c0880152613bf960e08301610e6b565b9060e08801918252613c0e6101008401610e6b565b6101008901908152613c236101208501610e6b565b9a6101208a019b8c52613c396101408601610e6b565b936101408b019485528b613c506101608801610e6b565b976101608d019889528c613c676101808a01610e6b565b9a61018082019b8c5252613c7c36858a61179e565b613c84610e41565b50613c8d61536e565b90613cf08251604060018060a01b036020860151169401516040519460208601925f516020615d115f395f51905f528452604087015260608601526080850152600860a08501523360c08501528560e085015260e084526118d561010085610d7e565b51902080921591821561443b575b505061138e57335f52600960205260405f208d5f5260205260405f2060405191613d2783610cc7565b81548352600360ff60018401541692613d44602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e571515908161442f575b506113735751600b811015610b6e5761441d5750518651613dc291613db2916001600160401b039081169116614bd0565b97516001600160401b0316614c05565b89515f52600a60205260405f20968a515f52600b60205260405f209c604051809e613dec82610d2c565b549160018060401b0383169182815260ff8460401c161590604060ff83159687602085015260481c1691015292614408575b5050611fa5578a515f52600c60205260ff600360405f20015460e01c166143f95760ff8a5116600181141590816143ed575b506143de576001600160401b03613e65614ba7565b16926103e884029560018060401b038716968703610ebf575160038a01546001600160401b03818116921691821091889083156143d4575b505081156143bd575b5061172c57895160608301516001600160a01b03918216911681036142fb57505190516001600160401b03918216911603611333575b6001600160a01b03613eec614c31565b169060405195869163152ae66760e21b8352604060048401525f918a54613f1281610c8f565b908160448701526001811690815f146142d75750600114614296575b50613f4b60a09593859384936003198584030160248601526117fc565b03915afa978815612048578a978d978b965f9b6141e4575b50928a9895925f516020615cf15f395f51905f5298959260ff60026101409a97015494519160018060a01b03905116925116936001851495866141cc575b866141b4575b50602060ff96976040519a613fbb8c610d11565b8b52818b019283526040808c0194855260608c0195865260808c0196875260a08c0197885298151560c08c0190815281515f908152600c8452999099208b5181558351600182015584516002820155855160039190910180546001600160a01b0319166001600160a01b03929092169190911781558651614045906001600160401b031682612edb565b875181548b5115158b1660e81b918b1660e01b61ffff60e01b1990911617179055519c519e01516001600160a01b03909e169d98614081613597565b9851604080519b8c5260208c019a909a529051988a0198909852516060890152516080880152516001600160a01b031660a0870152516001600160401b0390811660c087015290519190911660e08501529051151561010084015216610120820152a45191516001600160401b0316926140f9610e41565b50614102614ba7565b6040519461410f86610cc7565b82865260208601946008865260408701958187526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255965160028201559251600390930180546001600160401b039485166001600160401b03199091161781559551600896931692611308908490610ed3565b60808d01516001600160401b03161195506020613fa7565b60608d01516001600160401b03168110159650613fa1565b93979499509750939850935060a0813d60a01161428e575b8161420960a09383610d7e565b8101031261020e576002978a975f516020615cf15f395f51905f5296610140968f9660ff8e9661427760806040519261424184610cc7565b61424a816117d4565b8452602081015160208501526040810151604085015261426c606082016117e8565b6060850152016117e8565b60808201529d505092959850929598909396613f63565b3d91506141fc565b5f8c815260208120929450915b8183106142ba575050830160640191613f4b613f2e565b8054958301606401959095528994602092909201916001016142a3565b60ff191660648088019190915291151560051b86019091019350613f4b9050613f2e565b916060925f52600560205260405f20916040519261431884610cf6565b549260018060401b0384169283825260018060401b038560401c169182602082015260ff60018060401b038760801c169687604084015260c01c16159081159788910152956143a8575b50508315614393575b50508115614388575b5015613edc576282b42960e81b5f5260045ffd5b90508210155f614374565b516001600160401b0316141591505f8061436b565b516001600160401b0316141593505f80614362565b60401c6001600160401b031687101590505f613ea6565b119150875f613e9d565b637de75f3960e11b5f5260045ffd5b6002915014155f613e50565b636ba8a76560e11b5f5260045ffd5b516001600160401b0316141590505f80613e1e565b9d505050505050505050505050505090565b9050825114155f613d81565b90915014158f8290613cfe565b614450610e41565b50604051604435929091906001600160401b038416840361020e576001600160401b038481166020850152606435908116810361020e576001600160401b0381166040850152608435906001600160a01b038216820361020e576001600160a01b03828116606087015260a43596908716870361020e576001600160a01b03878116608088015260c43593908416840361020e576001600160a01b0384811660a089015260e43597908816881415928361020e576001600160a01b03891660c083015261010435946001600160401b038616860361020e576001600160401b0386811660e08501526101243597908816881415938461020e576001600160401b03891661010082810191909152815261456b61012082610d7e565b614573610e41565b5061457c61536e565b906145df8251604060018060a01b036020860151169401516040519460208601925f516020615d115f395f51905f528452604087015260608601526080850152600160a08501523360c08501528d60e085015260e084526118d561010085610d7e565b5190208a1580156149f8575b61138e57335f52600960205260405f208b5f5260205260405f206040519161461283610cc7565b81548352600360ff6001840154169261462f602086019485614a02565b60028101546040868101919091529101546001600160401b038082166060870152911c1660808401528151600b811015610b6e57151590816149ec575b506113735751600b811015610b6e576135715750614688615435565b9b60608d019560018060a01b03875151163303611342575f546001600160401b03868116911614801594906149d0575b5083156149b6575b508215614999575b508115614961575b50801561494d575b611333575f906001600160401b038616158015614931575b8015614909575b80156148ec575b61172c5761470d604091610ea7565b9a01519251516001600160a01b03169361020e5761020e5761020e576040519761473689610d47565b6001600160401b03908116808a5282821660208b015260408a81018590526001600160a01b038a1660608c0181905286841660808d01529690921660a09a8b018190525f80546001600160801b03191683179490931b600160401b600160801b031693909317909155600180546001600160a01b031916909317909255600280546001600160e01b0319169094179290971b600160a01b600160e01b031691909117909155600380546001600160401b0319169095179094556147f7610e41565b50614800614ba7565b6040519461480d86610cc7565b828652602086019460018652604087019560018060a01b03821687526060880193838552608089019060018060401b03168152335f52600960205260405f20875f5260205260405f208951815560018101925190600b821015610b6e57835460ff191660ff9290921691909117909255965160028201559251600390930180546001600160401b039485166001600160401b031990911617815595516001969316926148ba908490610ed3565b604051938452858060a01b03166020840152604083015260608201525f516020615d315f395f51905f5260803392a490565b508261020e5765083126e978d46001600160401b038816116146fe565b508261020e576001600160401b0361491f614ba7565b166001600160401b03881611156146f7565b505f92508291506001600160401b0387811690871610156146f0565b505f93506001600160a01b038916156146d8565b7f00000000000000000000000000000000000000000000000000000000000000006001600160a01b039081169116141590505f6146d0565b8551602001516001600160a01b039182169116141591505f6146c8565b8651516001600160a01b039182169116141592505f6146c0565b60408f01516001600160401b039182169116141593505f6146b8565b9050825114155f61466c565b50808a14156145eb565b600b821015610b6e5752565b60405190614a1b82610d47565b5f60a0838281528260208201528260408201528260608201528260808201520152565b9190614a48614a0e565b50614a51615435565b9260405191614a5f83610d47565b5f546001600160401b038082168552604091821c8116602086019081526001546001600160a01b03908116938701938452600254908116606088015260a090811c83166080880190815260035490931690870190815295978896949293929091614ac7614ba7565b6001600160401b039097168015988915614b92575b50508715614b7a575b508615614b5e575b508515614b3f575b50508315614b27575b508215614b0e575b505061133357565b516001600160401b039081169116101590505f80614b06565b516001600160401b039081169083161092505f614afe565b606001515190516001600160a01b039081169116141593505f80614af5565b60408201516001600160401b039182169116141595505f614aed565b516001600160401b038083169116141596505f614ae5565b516001600160401b0316141597505f80614adc565b42158015614bc1575b61172c57426001600160401b031690565b5065083126e978d44211614bb0565b90614bd9614a0e565b506001600160a01b0360206060614bee615435565b0151015116330361134257614c0291614a3e565b90565b6001600160401b031615801590614c1d575b613aac57565b506004546001600160401b03161515614c17565b7f0000000000000000000000000000000000000000000000000000000000000000906001600160a01b0382163f7f000000000000000000000000000000000000000000000000000000000000000003614c8657565b638154374b60e01b5f5260045ffd5b60208183031261020e578051906001600160401b03821161020e5701808203916101a0831261020e5760405192614ccb84610d62565b614cd4836117d4565b845260208301516020850152614cec604084016117e8565b604085015260608301516001600160401b03811161020e57830160c08184031261020e5760405190614d1d82610d47565b614d26816117d4565b8252614d34602082016117d4565b6020830152614d45604082016117d4565b6040830152614d56606082016117d4565b60608301526080818101519083015260a0810151906001600160401b03821161020e57019280601f8501121561020e578351614d9181611783565b91614d9f6040519384610d7e565b8183526020828701011161020e576020815f928260c098018386015e8301015260a08201526060850152614dd5608084016117e8565b6080850152609f19011261020e5761018090604051614df381610d47565b614dff60a083016117e8565b8152614e0d60c083016117e8565b602082015260e08201516040820152614e2961010083016117e8565b6060820152614e3b61012083016117e8565b608082015261014082015160a082015260a0840152614e5d61016082016117e8565b60c08401520151801515810361020e5760e082015290565b9081602091031261020e575160ff8116810361020e5790565b7f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316614ee38282615347565b1580156152ed575b8015615293575b61528d577f000000000000000000000000000000000000000000000000000000000000000091604051635cee23db60e01b81528360048201525f81602481865afa5f9181615269575b50614f4857505050505f90565b60408101516001600160401b031615908115615252575b8115615238575b81156151f8575b506151f1576040516001621794a360e21b031981527f00000000000000000000000000000000000000000000000000000000000000006001600160a01b031690602081600481855afa9081156120485760059160ff915f916151c2575b501614938461515f575b50836150ea575b83615084575b505081614fec575090565b6040516331070bc960e21b81529091506020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa908115612048575f9161504a575b506001600160a01b03161490565b90506020813d60201161507c575b8161506560209383610d7e565b8101031261020e57615076906117d4565b5f61503c565b3d9150615058565b6004919293506020906040519283809263448a975d60e01b82525afa908115612048575f916150b8575b5014905f80614fe1565b90506020813d6020116150e2575b816150d360209383610d7e565b8101031261020e57515f6150ae565b3d91506150c6565b6040516331070bc960e21b8152909350602081600481875afa80156120485783915f91615123575b506001600160a01b03161492614fdb565b9150506020813d602011615157575b8161513f60209383610d7e565b8101031261020e5761515183916117d4565b5f615112565b3d9150615132565b604051633fa8430d60e11b815291945090602081600481885afa908115612048575f91615190575b5014925f614fd4565b90506020813d6020116151ba575b816151ab60209383610d7e565b8101031261020e57515f615187565b3d915061519e565b6151e4915060203d6020116151ea575b6151dc8183610d7e565b810190614e75565b5f614fca565b503d6151d2565b5050505f90565b60609081015101517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b039081169116141590505f614f6d565b6060810151602001516001600160a01b0316159150614f66565b6060810151516001600160a01b0316159150614f5f565b6152869192503d805f833e61527e8183610d7e565b810190614c95565b905f614f3b565b50505f90565b506152e77f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b15614ef2565b506153417f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b15614eeb565b90813b15159182615364575b8261535d57505090565b3f14919050565b8115159250615353565b5f6040805161537c81610d2c565b828152826020820152015260405161539381610d2c565b4681523060208201527f0000000000000000000000000000000000000000000000000000000000000000604082015290565b604051906153d282610d62565b5f60e0838281528260208201528260408201526040516153f181610d47565b838152836020820152836040820152836060820152836080820152606060a08201526060820152826080820152615426614a0e565b60a08201528260c08201520152565b61543d6153c5565b506154466153c5565b5061544f6153c5565b507f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03166154a58282615347565b15614c86577f000000000000000000000000000000000000000000000000000000000000000090604051635cee23db60e01b81528260048201525f81602481855afa5f91816159b2575b5061550357638154374b60e01b5f5260045ffd5b60408101519093906001600160401b031615801561599c575b614c8657606084015160208101516001600160a01b03161593908415615960575b508315615904575b83156158a8575b8315615826575b8315615799575b5082156156fa575b821561566d575b5081156155d1575b50614c8657906155ca7f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b15614c8657565b6040516331070bc960e21b81529091506020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa908115612048575f91615633575b506001600160a01b031614155f615571565b90506020813d602011615665575b8161564e60209383610d7e565b8101031261020e5761565f906117d4565b5f615621565b3d9150615641565b60405163448a975d60e01b8152919250906020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa908115612048575f916156c8575b501415905f615569565b90506020813d6020116156f2575b816156e360209383610d7e565b8101031261020e57515f6156be565b3d91506156d6565b6040516331070bc960e21b81529092506020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa80156120485782915f9161575d575b506001600160a01b0316141591615562565b9150506020813d602011615791575b8161577960209383610d7e565b8101031261020e5761578b82916117d4565b5f61574b565b3d915061576c565b604051633fa8430d60e11b8152919350906020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa908115612048575f916157f4575b501415915f61555a565b90506020813d60201161581e575b8161580f60209383610d7e565b8101031261020e57515f6157ea565b3d9150615802565b6040516001621794a360e21b031981529093506020816004817f00000000000000000000000000000000000000000000000000000000000000006001600160a01b03165afa9081156120485760059160ff915f91615889575b5016141592615553565b6158a2915060203d6020116151ea576151dc8183610d7e565b5f61587f565b92506158fd7f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b159261554c565b92506159597f00000000000000000000000000000000000000000000000000000000000000007f00000000000000000000000000000000000000000000000000000000000000006001600160a01b0316615347565b1592615545565b606001517f00000000000000000000000000000000000000000000000000000000000000006001600160a01b039081169116141593505f61553d565b506060840151516001600160a01b03161561551c565b6159c79192503d805f833e61527e8183610d7e565b905f6154ef565b9091815192604060018060a01b036020850151169301516040519360208501957f81b937bab123e78e24b1b0d279caa0c94d395aed49cc46a8c7bdb87f1720b12a875260408601526060850152608084015260018060a01b031660a083015260c082015260c081526137ce60e082610d7e565b6001600160401b03168015610ebf575f190190565b600181015490815f52600760205260405f2091615a766101408501612069565b8015615c8d575b8015615c7f575b8015615c59575b8015615c36575b61342f5760ff600284015416615bd15750909161010081013591825f52600760205260405f209260018501541491821592615bc1575b8215615b9a575b8215615b71575b50508015615b5c575b8015615b47575b61342f578154610dd992615b0f91615b099060401c6001600160401b0316615a41565b90610ed3565b8054615b3090615b2a9060801c6001600160401b0316615a41565b82610efc565b8054615b099060401c6001600160401b0316612541565b50805460801c6001600160401b031615615ae6565b50815460401c6001600160401b031615615adf565b60ff919250615b8561016060029201612069565b92015460401c16151590151514155f80615ad6565b83549092506001600160401b0390811690615bb86101208501610e7f565b16141591615acf565b600284015460ff16159250615ac8565b6101008401351492831593615c0f575b508215615bf1575b505061342f57565b6002015490546001600160401b039081169116141590505f80615be9565b615c1e91935061012001610e7f565b81546001600160401b0391821691161415915f615be1565b5082546001600160401b0390811690615c5160e08701610e7f565b161415615a92565b5060028201546001600160401b0390811690615c7760c08701610e7f565b161415615a8b565b5060a0840135811415615a84565b5081546001600160a01b0390811690615ca860608701610e93565b161415615a7d56feb4964346a7f0d4466e88dee7beae5ae14ca92aaa712ae7c77d9138bff45a1ce43276b5d773a2176037d52a2d7bcbfd7a0f4dfcfe4a2f9803e142f082e7a37a9765fa1db34502470e2a0d9a7e0c4667b581dbd5da5248eccec5abfe68533d598ee74e15b5a258078a45ca49c620c58c1d1d6d81887f78c5764bf276d0e6a202f7bff1c9529e0de1300cfe17ad3478b5ee63ea794915f494e7db83c1cd58a679c3a2646970667358221220a55ef0b066ce3823b79a8828f9eab6ddac091791e170659c97f2b64a0ba090a264736f6c634300081e0033" as const;
export const danceCapturePolicyAbi = [
  {
    "type": "function",
    "name": "VERSION",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "verifyRegistration",
    "inputs": [
      {
        "name": "encoded",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "tuple",
        "internalType": "struct DanceCapturePolicyV2.RegistrationFacts",
        "components": [
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "submissionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "captureHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "submissionHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "recordingReplayKey",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "trustedSubmittedAtMs",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "reviewDeadlineMs",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "verifyVerdictContext",
    "inputs": [
      {
        "name": "captureAbi",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "decisionAbi",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "facts",
        "type": "tuple",
        "internalType": "struct DanceCapturePolicyV2.CaptureFacts",
        "components": [
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "accountCommitment",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "groupId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "opensAtMs",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "cutoffAtMs",
            "type": "uint64",
            "internalType": "uint64"
          }
        ]
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "error",
    "name": "InvalidCapture",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidIdentity",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidReference",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidSubmission",
    "inputs": []
  },
  {
    "type": "error",
    "name": "InvalidWindow",
    "inputs": []
  },
  {
    "type": "error",
    "name": "SelfReview",
    "inputs": []
  }
] as const;
export const danceCapturePolicyBuild = {
  "schema": "pirate.publication-build/1",
  "contract": "DanceCapturePolicyV2",
  "compiler": "0.8.30+commit.73712a01",
  "evmVersion": "cancun",
  "optimizerRuns": 1,
  "viaIR": true,
  "abiSha256": "0xa7ed29fa4e966d02077410a8ba91ee5aea1cc3abf7c5a052349e65a03379dad7",
  "runtimeTemplateHash": "0x00bf638e1bce708719d0237ca13ed2e5012c641921c6544be5898e5cd828b076",
  "runtimeBytes": 6676,
  "immutableReferences": {},
  "sources": {
    "contracts/dance/DanceCapturePolicyV2.sol": {
      "keccak256": "0x2ca953b6423ace738a9236c7e3e0b9dc3bed4a2636cf1409ebb88ab87e802473",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://a865663b6280472fdb90467a29a19e9b30bd875554f6082bef234383b250c73d",
        "dweb:/ipfs/QmRFMZdf7j7GDMepHihCZvjofzg3DP9THy3R7zFatVU15A"
      ]
    },
    "contracts/dance/DanceVerdictWireV2.sol": {
      "keccak256": "0x6abb8c5cc8f15983ac4e1d93dc1e4e5b10cd0be18e85ebcbf338938fe471eec2",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://89afbd84d79da430234e2ca6581f5d389a4d6b234d3d87e93249bc2b2f732a10",
        "dweb:/ipfs/QmNzjoFHUs9gYmTWkNtgnbbquxFfcKNp7jyws3TWK3dejQ"
      ]
    },
    "contracts/interfaces/community/ICommunityPostsV1.sol": {
      "keccak256": "0x4049e71f8d0ba83114549fb653b0bf2b94a183ba32fdf8a659328259ed568ba0",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://ca8cfdb02904ecb405c7c8403876a381ea41a48f5e2b5c4564a466c915a1a365",
        "dweb:/ipfs/Qmc6CJu6377tGnZZTcVCEXicci6ZB6bPTE7uqF9FNHKMo1"
      ]
    }
  }
} as const;
export const danceCapturePolicyRuntime = "0x6080806040526004361015610012575f80fd5b5f905f3560e01c908163530d1971146103475750806354ab999c1461005d5763ffa1ad741461003f575f80fd5b3461005a578060031936011261005a57602060405160028152f35b80fd5b503461005a57604036600319011261005a576004356001600160401b0381116103435761008e903690600401610ad6565b9091906024356001600160401b03811161033f576100b0903690600401610ad6565b9390926100bb610e3f565b508061032b5750610380821480159061031f575b610310576100dc33610e69565b918101610380828203126102f8576101a0926100fc61010b928694610be3565b610104610f09565b9133610f56565b93810103126102f85760405190602082016001600160401b038111838210176102fc5760408190526101a081016001600160401b038111828210176102fc5760405281358152602082013560ff811681036102f857602082015261025760408201916040840135835261018060608501610bc2565b936060820194855261019460808201610bae565b916080810192835260a081019660a083013588526102256101806101ba60c08601610bae565b9460c085019586526101ce60e08201610bae565b60e08601526101e06101008201610bae565b6101008601526101f36101208201610bae565b6101208601526102066101408201610bae565b6101408601526102196101608201610bae565b61016086015201610bae565b61018083015252835185519251875192516001600160401b03908116949116916001600160a01b039091169033611386565b519160208401928351149182156102df575b5081156102d0575b506102c1576040805183516001600160a01b031681529151602083015280830151908201526060808301516001600160401b0390811691830191909152608092830151169181019190915260a090f35b633c82b95f60e11b5f5260045ffd5b9050516040830151145f610271565b5184516001600160a01b0390811691161491505f610269565b5f80fd5b634e487b7160e01b5f52604160045260245ffd5b63e10d68f760e01b5f5260045ffd5b506101a08414156100cf565b634e487b7160e01b81526011600452602490fd5b8280fd5b5080fd5b346102f85760203660031901126102f8576004356001600160401b0381116102f8575f61037a60c0923690600401610ad6565b92909361038681610b03565b8281526020810183905260408101839052606081018390526080810183905260a08101839052015261054091610400906105608303610865576103c833610e69565b90838101918183039061056082126102f8576040516103e681610b03565b6103ef84610bae565b81526103fd60208501610bae565b602082015261040e60408501610bae565b604082015261041f60608501610bae565b6060820152610432608085019586610be3565b9460808201958652610140878601946103ff1901126102f8578860c06040519361045b85610b1e565b8635855261042088013560208601526104408801356040860152610460880135606086015261048d6104808901610bae565b60808601526104a088013560a08601526104c0880135828601526104b46104e08901610bae565b60e08601526104c66105008901610bae565b6101008601526104d96105208901610bae565b61012086015260a081019485520195013585526104f4610f09565b906105028288518633610f56565b508888116102f857610518906103803691610e09565b91835191610584602086019460018060a01b03865116946040880195865190604051927f1a344c6e1edb22508737847cf689adb882c6b6e6dc4f6bb894028f19e2e8e87460208501526040840152606083015260808201526080815261057f60a082610b8b565b61131e565b602081519101209682519182518a5160018060a01b0360408201511690519089519160018060a01b038a51169189516040519360208501957f81b937bab123e78e24b1b0d279caa0c94d395aed49cc46a8c7bdb87f1720b12a875260408601526060850152608084015260a083015260c082015260c0815261060760e082610b8b565b51902014801590610ab4575b8015610aa8575b8015610a93575b8015610a8a575b6108655760e0830180516001600160401b0316919061064683611609565b15928315610a77575b8315610a66575b508215610a44575b8215610a26575b82156109fb575b5081156109cd575b81156109b0575b508015610991575b8015610971575b61096257606082015160018060401b0360808401511690825188519260018060a01b038951169288516040519460208601967fbf44115315a11e91df4c8455678e511fdee0a1ca7e0409bde947d980569a897b88526040870152606086015260808501528c60a085015260c084015260e0830152610100820152610100815261071561012082610b8b565b51902080604084015114928315936108ef575b8315610874575b505050610865575195604060018060a01b0391510151169789875198116102f85789116102f85761076e8460e09a6107c696506103ff19013691610e09565b92519160018060a01b03905116905190604051927f3a2294aa55a7aa41ea51ce2ab6da7074087a082dd845e31ed99f65395cb689d960208501526040840152606083015260808201526080815261057f60a082610b8b565b6020815191012060a08301519160018060401b0387850151169361010060018060401b03910151169460c06040516107fd81610b03565b8881526020810192835260408101938452606081019485526080810195865260a081019687520195865260405196875251602087015251604086015251606085015251608084015260018060401b0390511660a083015260018060401b0390511660c0820152f35b633e55b3b960e21b5f5260045ffd5b60c0919293500151915186519160018060a01b038751169186516040519360208501957f573643a975393215e6185dda9c340257a184ad09fce65e714157b560b8b2f572875260408601526060850152608084015260a083015260c082015260c081526108e260e082610b8b565b51902014158b808061072f565b925060a0830151825188519060018060a01b038951169088516040519260208401947f72ceb0851704fcf38d6586d280d22acb4e746f8f6ff0d7ee76d21ac40b99c8bc865260408501526060840152608083015260a082015260a0815261095760c082610b8b565b519020141592610728565b63392334ed60e01b5f5260045ffd5b506101208201516101008301516001600160401b0391821691161161068a565b506101208201516109aa906001600160401b0316611609565b15610683565b6101008401516001600160401b039081169116101590508d61067b565b6101008401518b5160c001519192506001600160401b03908116916109f390821661135e565b161190610674565b61010085015190519192506001600160401b0390811691610a1d90821661135e565b1610908e61066c565b61010085015181516001600160401b03918216911610159250610665565b610100850151909250610a5f906001600160401b0316611609565b159161065e565b661fffffdbf37bff1092508f610656565b6001600160401b0383168111935061064f565b50815115610628565b5060808301516001600160401b031615610621565b5060608301511561061a565b508860208401511415610613565b634e487b7160e01b5f52601160045260245ffd5b9181601f840112156102f8578235916001600160401b0383116102f857602083818601950101116102f857565b60e081019081106001600160401b038211176102fc57604052565b61014081019081106001600160401b038211176102fc57604052565b60c081019081106001600160401b038211176102fc57604052565b60a081019081106001600160401b038211176102fc57604052565b606081019081106001600160401b038211176102fc57604052565b601f909101601f19168101906001600160401b038211908210176102fc57604052565b35906001600160401b03821682036102f857565b35906001600160a01b03821682036102f857565b359081151582036102f857565b809291039161038083126102f857604051610bfd81610b1e565b80938235825260208301356020830152610c1960408401610bc2565b6040830152610c2a60608401610bae565b606083015260808301356080830152610c4560a08401610bae565b60a0830152610c5660c08401610bae565b60c083015260e060df198201126102f857604051610c7381610b03565b60e08401358152610c876101008501610bc2565b602082015261012084013560408201526101408401356060820152610caf6101608501610bae565b608082015261018084013560a08201526101a084013560c082015260e08301526101006101bf198201126102f857604051610100810191906001600160401b038311818410176102fc5760c092604052610d0c6101c08601610bd6565b81526101e08501356020820152610d266102008601610bae565b6040820152610d386102208601610bae565b6060820152610240850135608082015261026085013560a0820152610d606102808601610bae565b83820152610d716102a08601610bae565b60e08201526101008401526102bf1901126102f85761012090610de561036060405194610d9d86610b3a565b610daa6102c08201610bd6565b86526102e0810135602087015261030081013560408701526103208101356060870152610dda6103408201610bae565b608087015201610bae565b60a08401520152565b6001600160401b0381116102fc57601f01601f191660200190565b929192610e1582610dee565b91610e236040519384610b8b565b8294818452818301116102f8578281602093845f960137010152565b60405190610e4c82610b55565b5f6080838281528260208201528260408201528260608201520152565b5f60408051610e7781610b70565b828152826020820152015260018060a01b0316604051633fa8430d60e11b8152602081600481855afa908115610efe575f91610ecc575b5060405191610ebc83610b70565b4683526020830152604082015290565b90506020813d602011610ef6575b81610ee760209383610b8b565b810103126102f857515f610eae565b3d9150610eda565b6040513d5f823e3d90fd5b42158015610f33575b61096257426001600160401b039081166103e802908116908103610ac25790565b5065083126e978d44211610f12565b51906001600160401b03821682036102f857565b9092610f60610e3f565b508251159081156112fd575b81156112e2575b506103105760208201928351926040810191610fbd60018060a01b038451169560018060401b0360608501511696608085019788519160018060401b0360a0880151169389611386565b60e08201516040516367b2cf1d60e01b8152916020836004816001600160a01b038a165afa928315610efe575f9361129e575b508151815114801590611284575b8015611272575b8015611266575b8015611251575b8015611245575b8015611239575b6103105760405f91015160446060840151916040519586938492635134816760e11b84526004840152602483015260018060a01b03165afa918215610efe575f92611149575b5060208201516002811015611135571591821592611115575b8215611100575b505061031057610120816110a36101006110ad9401518661162e565b0192835190611848565b51925191519051608081015160a090910151604051946001600160401b03918216949190921692916001600160a01b03166110e786610b55565b8552602085015260408401526060830152608082015290565b60a09192506080015191015114155f80611087565b604081015160808301516001600160401b03908116911614159250611080565b634e487b7160e01b5f52602160045260245ffd5b9091503d805f833e61115b8183610b8b565b8101906020818303126102f8578051906001600160401b0382116102f857019060c0828203126102f8576040519161119283610b3a565b80518352602081015160028110156102f85760208401526111b560408201610f42565b60408401526111c660608201610f42565b60608401526080818101519084015260a0810151906001600160401b0382116102f8570181601f820112156102f85780519061120182610dee565b9261120f6040519485610b8b565b828452602083830101116102f857815f9260208093018386015e8301015260a0820152905f611067565b5060c082015115611021565b5060a08201511561101a565b5060808201516001600160401b031615611013565b5060608201511561100c565b50604082015160408201511415611005565b5060208201516001600160a01b0384811691161415610ffe565b9092506020813d6020116112da575b816112ba60209383610b8b565b810103126102f857516001600160a01b03811681036102f857915f610ff0565b3d91506112ad565b60c08401516001600160401b0390811691161090505f610f73565b60c0840151909150611317906001600160401b0316611609565b1590610f6c565b61135c906020808095946040519684889551918291018487015e8401908282015f8152815193849201905e01015f815203601f198101845283610b8b565b565b6001600160401b0390811663240c84000191908211610ac257565b519081151582036102f857565b6040516381638e9b60e01b8152600481018390526001600160a01b03909116959394919290919060a0836024818a5afa958615610efe575f905f915f935f965f9a61158a575b5060a060249a9b6040519b8c809263ef161bcb60e01b82528a60048301525afa978815610efe575f9a5f99611527575b50159a8b15611515575b8b15611503575b8b156114fa575b8b156114e8575b8b156114df575b508a156114c7575b505088156114af575b505086156114a4575b5050841561148d575b508315611484575b50821561146c575b505061145d57565b63178423dd60e01b5f5260045ffd5b6001600160401b039182169116141590505f80611455565b1592505f61144d565b6001600160401b038381169116141593505f611445565b141594505f8061143c565b6001600160401b039182169116141596505f80611433565b6001600160a01b039182169116141598505f8061142a565b159a505f611422565b6001600160401b038a16159b5061141b565b86159b50611414565b6001600160401b038416159b5061140d565b6001600160a01b038216159b50611406565b9a50975060a08a3d60a011611582575b8161154460a09383610b8b565b810103126102f85761157b608061155a8c610f42565b9b61156760208201610f42565b5061157460408201610f42565b5001611379565b975f6113fc565b3d9150611537565b945095505096505060a0813d60a011611601575b816115ab60a09383610b8b565b810103126102f8578051926001600160a01b03841684036102f8576024966115d560208401610f42565b60408401519260a06115f560806115ee60608901610f42565b9701611379565b97929495979a506113cc565b3d915061159e565b6001600160401b0316801515908161161f575090565b661fffffffffffff9150111590565b60018060401b0360e08301511662046500811090811561183b575b811561180f575b506116cc5781511561179957602082019160808351602460405180958193634bd8588b60e01b8352600483015260018060a01b03165afa928315610efe575f5f915f945f96611738575b50511594851561172b575b8515611722575b508415611706575b5083156116ea575b5082156116db575b50506116cc57565b632fa0ffc960e11b5f5260045ffd5b60800151141590505f806116c4565b60408201516001600160401b039182169116141592505f6116bc565b60608301516001600160401b039182169116141593505f6116b4565b1594505f6116ac565b60a08401511595506116a5565b9450945050506080823d608011611791575b8161175760809383610b8b565b810103126102f85761176882610f42565b9161177560208201610f42565b611786606060408401519301611379565b93909193945f61169a565b3d915061174a565b50602081015115908115916117f8575b81156117e1575b81156117d3575b81156117c5575b506116cc57565b60a09150015115155f6117be565b6080810151151591506117b7565b60608101516001600160401b0316151591506117b0565b60408101516001600160401b0316151591506117a9565b60c08401516001600160401b039081169250908103908111610ac2576001600160401b0316105f611650565b6215f90081119150611649565b9080511561196a5760208101511591821561195d575b82156118e6575b5081156118c5575b81156118a4575b8115611882575b5061031057565b608081015160a0909101516001600160401b039182169116111590505f61187b565b60a08101519091506118be906001600160401b0316611609565b1590611874565b60808101519091506118df906001600160401b0316611609565b159061186d565b606082015160405163a363a26760e01b815292935090602090839060049082906001600160a01b03165afa918215610efe575f92611929575b501415905f611865565b9091506020813d602011611955575b8161194560209383610b8b565b810103126102f85751905f61191f565b3d9150611938565b604082015115925061185e565b602081015115801592506119d0575b81156119c2575b81156119ab575b8115611994575061031057565b60a001516001600160401b0316151590505f61187b565b60808101516001600160401b031615159150611987565b606081015115159150611980565b60408101511515915061197956fea2646970667358221220bc91c20466b09d27db97cb80a55e834fb6a352a5843b46cac6d849dadff60a5864736f6c634300081e0033" as const;
